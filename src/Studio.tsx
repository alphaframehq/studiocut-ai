import { useShallow } from 'zustand/react/shallow';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  AudioLines,
  Captions,
  Film,
  FolderOpen,
  GalleryVerticalEnd,
  Monitor,
  Plus,
  ScanLine,
  SlidersHorizontal,
  Sparkles,
  Unplug,
  Workflow,
  Clapperboard,
  CheckCircle2,
  FileOutput,
  Box,
} from 'lucide-react';
import { native, useProject } from './store';
import { getRecentProjects } from './preferences';
import { QuickBin } from './QuickBin';
import { MediaLibrary } from './MediaLibrary';
import { Timeline } from './TimelinePanel';
import { SequenceReview } from './SequenceReview';
import './integration.css';
import { Preview } from './Preview';
import { AnalysisPanel } from './AnalysisPanel';
import { DirectorPanel } from './DirectorPanel';
import { FinishingPanel } from './FinishingPanel';
import { McpPanel } from './McpPanel';
import { ApiConnectionsPanel } from './ApiConnectionsPanel';
import { ScopesPanel } from './ScopesPanel';
import { AudioMixer } from './AudioMixer';
import { ProxyToggle } from './ProxyToggle';
import { SetupCheck } from './SetupCheck';
import { SourceMonitor } from './SourceMonitor';
import { Scene3DPanel } from './Scene3DPanel';
import { studioHref, type Stage, type Panel, type StudioRoute } from './routes';
import { timelineEnd } from './timeline';

const tools = [
  ['media', MediaLibrary], ['director', DirectorPanel], ['analysis', AnalysisPanel],
  ['inspector', FinishingPanel], ['audio', AudioMixer], ['scopes', ScopesPanel],
  ['proxies', ProxyToggle], ['connections', ApiConnectionsPanel], ['mcp', McpPanel], ['scene3d', Scene3DPanel],
] as const;
type Tool = (typeof tools)[number][0] | 'edit' | 'review' | 'deliver';
const stages = [
  ['media', 'Media', Film], ['director', 'AI Director', Sparkles], ['edit', 'Edit', Clapperboard],
  ['finish', 'Finish', SlidersHorizontal], ['review', 'Review', CheckCircle2], ['deliver', 'Deliver', FileOutput],
] as const;
const stagePanels: Record<Stage, readonly [Panel, string, typeof Film][]> = {
  media: [['proxies', 'Proxies', GalleryVerticalEnd]],
  director: [['connections', 'APIs', Unplug], ['mcp', 'MCP', Workflow]],
  edit: [['analysis', 'Analysis', Captions]],
  finish: [['audio', 'Mixer', AudioLines], ['scopes', 'Scopes', ScanLine], ['scene3d', '3D Scene', Box]],
  review: [], deliver: [],
};
const descriptions: Record<Stage, string> = {
  media: 'Import and organize your source material.',
  director: 'Brief the director, draft a cut and approve edits without touching originals.',
  edit: 'Shape picture and sound on the shared timeline.',
  finish: 'Adjust selected clips, color, sound and scopes.',
  review: 'Check the cut, review outstanding decisions and inspect the deliverable.',
  deliver: 'Prepare an output from this project, then monitor the render.',
};

export function Projects({
  create,
  open,
  recent,
  close,
  requested,
}: {
  create: (format: string) => void;
  open: () => void;
  recent: (path: string) => void;
  close: () => void;
  requested?: string;
}) {
  const { project, busy, autosaving, saved } = useProject(useShallow(({ frame: _frame, ...rest }) => rest));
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
      {requested && <p className="project-link-notice" role="status">This link belongs to another or unopened project. Open its project file to continue; the current edit has not been replaced.</p>}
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
              <i key={i} style={{ height: 16 + 80 * Math.abs(Math.sin(i * 0.47) * Math.cos(i * 0.088)) + '%' }} />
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
        <a className="project-row resume" href={studioHref(project.id, 'media')}>
          <Film size={20} />
          <div>
            <small>Current session · {saved ? 'Saved' : 'Unsaved changes'}</small>
            <strong>{project.name}</strong>
          </div>
          Resume edit →
        </a>
      )}
      {project && <button className="button secondary" disabled={disabled} onClick={close}>Close current session</button>}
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
          Import short clips or open a .studiocut file. Use the desktop app for FFmpeg analysis, AI tools and video
          export.
        </p>
      )}
    </main>
  );
}

function WorkflowPanel({ stage, projectId, openExport }: { stage: 'edit' | 'review' | 'deliver'; projectId: string; openExport: () => void }) {
  const { project, selected, saved } = useProject(useShallow(({ frame: _frame, ...rest }) => rest));
  const [sourceOpen,setSourceOpen]=useState(false);
  const sourceAsset=project?.assets.find(a=>a.id===project.tracks.flatMap(t=>t.clips).find(c=>c.id===selected)?.assetId);
  if (!project) return null;
  const count = project.tracks.reduce((n, track) => n + track.clips.length, 0);
  const duration = timelineEnd(project.tracks) / project.settings.fps;
  return <section className="workflow-panel">
    <h2>{stage === 'edit' ? 'Editing desk' : stage === 'review' ? 'Review the cut' : 'Delivery desk'}</h2>
    <p>{project.assets.length} sources · {count} clips · {duration.toFixed(2)} seconds</p>
    {stage === 'edit' ? <>
      <p>{selected ? 'A clip is selected. Trim, split, move or finish it using the timeline.' : 'Select a clip in the timeline to edit. Add footage from Media or draft an assembly with the Director.'}</p>
      {sourceAsset&&sourceAsset.kind!=='scene3d'&&<button className="button primary" onClick={()=>setSourceOpen(true)}>Open selected clip source</button>}
      {sourceOpen&&sourceAsset&&sourceAsset.kind!=='scene3d'&&<SourceMonitor asset={sourceAsset} close={()=>setSourceOpen(false)}/>}
      <a className="button secondary" href={studioHref(projectId, 'media')}>Source media</a>
      <a className="button secondary" href={studioHref(projectId, 'director')}>AI Director</a>
      <a className="button secondary" href={studioHref(projectId, 'finish')}>Inspector</a>
      <a className="button secondary" href={studioHref(projectId, 'finish','scene3d')}>{sourceAsset?.kind==='scene3d'?'Edit 3D scene':'Create 3D scene'}</a>
      <ProjectInfo />
    </> : <>
      <ul className="workflow-checklist">
        <li>{project.assets.length ? 'Sources imported' : 'Import source media first'}</li>
        <li>{count ? `${count} timeline clips to review` : 'Timeline is empty — assemble a cut'}</li>
        <li>{saved ? 'Project saved' : 'Save your project before delivery'}</li>
      </ul>
      <p>Inspect picture and sound in the monitor; some finishing and layer effects require a render check. These indicators are project facts, not a quality certification.</p>
      {stage === 'review' ? <><SequenceReview/><a className="button secondary" href={studioHref(projectId, 'director')}>Review AI proposals</a><a className="button secondary" href={studioHref(projectId, 'finish')}>Check picture and sound</a><a className="button primary" href={studioHref(projectId, 'deliver')}>Continue to delivery</a></> : <><p>{native ? 'Choose file settings, render and see job progress. Original media is preserved.' : 'Rendering requires the desktop app. You can download the project from this browser.'}</p><button className="button primary" onClick={openExport}>Output settings &amp; render jobs</button><a className="button secondary" href={studioHref(projectId, 'review')}>Back to review</a></>}
    </>}
  </section>;
}
function Dock({ route, projectId, openExport }: { route: StudioRoute; projectId: string; openExport: () => void }) {
  const tool: Tool = route.panel ?? (route.stage === 'finish' ? 'inspector' : route.stage);
  // Retain local forms and pending proposals when switching stages. Do not keep expensive scopes mounted.
  const [seen, setSeen] = useState<Set<Tool>>(() => new Set());
  useEffect(() => setSeen(prev => prev.has(tool) ? prev : new Set(prev).add(tool)), [tool]);
  return <div className="dock">
    {tools.map(([id, Component]) => {
      if (tool !== id && (!seen.has(id) || id === 'scopes')) return null;
      return <div key={id} hidden={tool !== id} className="dock-panel">
        {id === 'media' && <h2>Media library</h2>}
        {id==='scene3d'?<Scene3DPanel active={tool===id}/>:<Component />}
        {id === 'media' && <ProjectInfo />}
      </div>;
    })}
    {(['edit', 'review', 'deliver'] as const).map(stage => tool === stage && <div key={stage} className="dock-panel"><WorkflowPanel stage={stage} projectId={projectId} openExport={openExport}/></div>)}
  </div>;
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

export function Studio({ route, openExport }: { route: StudioRoute; openExport: () => void }) {
  const projectId = route.projectId!;
  const [height, setHeight] = useState(42);
  const stage = useRef<HTMLDivElement>(null);
  const resize = (value: number) => setHeight(Math.min(64, Math.max(25, value)));
  return (
    <main className="studio">
      <nav className="tool-nav" aria-label="Studio workflow">
        {stages.map(([id, label, Icon], index) => (
          <a key={id} href={studioHref(projectId, id)} aria-current={route.stage === id ? 'page' : undefined}>
            <small aria-hidden="true">{index + 1}</small><Icon size={17} />{label}
          </a>
        ))}
      </nav>
      <div className="workspace-context">
        <span>{descriptions[route.stage]}</span>
        {stagePanels[route.stage].length > 0 && <nav aria-label={`${route.stage} tools`} className="context-tools">
          <a aria-current={!route.panel ? 'page' : undefined} href={studioHref(projectId, route.stage)}>{route.stage === 'finish' ? 'Inspector' : route.stage === 'director' ? 'Brief & review' : route.stage === 'media' ? 'Library' : 'Timeline'}</a>
          {stagePanels[route.stage].map(([id, label, Icon]) => <a key={id} aria-current={route.panel === id ? 'page' : undefined} href={studioHref(projectId, route.stage, id)}><Icon size={14}/>{label}</a>)}
        </nav>}
      </div>
      <div className="stage" ref={stage} style={{ '--timeline-size': height + '%' } as CSSProperties}>
        <div className={'workspace-top'+(route.stage==='media'?'':' with-bin')}>
          {route.stage!=='media' && <QuickBin/>}
          <Dock route={route} projectId={projectId} openExport={openExport} />
          <Preview />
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
          onDoubleClick={() => resize(42)}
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
