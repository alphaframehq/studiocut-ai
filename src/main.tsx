import { useShallow } from 'zustand/react/shallow';
import { Component, StrictMode, useEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowRight, Download, LockKeyhole, Save, Scissors, X } from 'lucide-react';
import { native, useProject } from './store';
import './design-tokens.css';
import './styles.css';
import './analysis.css';
import { Projects, Studio } from './Studio';
import { currentRoute, routeForProject, studioHref } from './routes';
import { ExportModal } from './ExportModal';
import { SettingsModal } from './SettingsModal';
import { JobTray } from './JobTray';
import { projectReplacementJobs } from './jobRegistry';
import './studio.css';

/** Last-resort guard: a render crash must never take the whole app (and
 * the project on disk) down without telling the user what happened. */
class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error) {
    console.error(error);
  }
  render() {
    if (this.state.error) {
      return (
        <div className="error-boundary" role="alert">
          <h2>Something went wrong in the editor.</h2>
          <p>Your project file on disk is untouched. Reload to try again — autosave may have a newer backup.</p>
          <pre>{this.state.error.message}</pre>
          <button className="button primary" onClick={() => window.location.reload()}>
            Reload StudioCut
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function App() {
  const {
    project,
    session,
    autosaveFailed,
    projectPath,
    saved,
    busy,
    autosaving,
    recovery,
    message,
    error,
    createProject,
    closeProject: closeProjectSession,
    openProject,
    openProjectByPath,
    saveProject,
    autosave,
    recoverProject,
    discardRecovery,
  } = useProject(useShallow(({ frame: _frame, ...rest }) => rest));
  const [locationRoute, setRoute] = useState(() => currentRoute());
  const pendingDeepLink = useRef(locationRoute.stage === 'projects' ? null : locationRoute);
  const lastSession = useRef(0);
  const route = routeForProject(locationRoute, project?.id);
  const [name, setName] = useState('Untitled project');
  const [format, setFormat] = useState('1920x1080');
  const [fps, setFps] = useState(30);
  const dialog = useRef<HTMLDialogElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const exportControl = useRef<HTMLSpanElement>(null);
  const home = !project || route.stage === 'projects';
  const locked = busy || autosaving || !!recovery;
  useEffect(() => {
    const change = () => {
      const next = currentRoute();
      if (routeForProject(next, useProject.getState().project?.id).stage === 'projects') {
        useProject.setState({ playing: false });
      }
      pendingDeepLink.current = next.stage === 'projects' ? null : next;
      setRoute(next);
    };
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);
  useEffect(() => {
    if (!project || lastSession.current === session) return;
    lastSession.current = session;
    const requested = pendingDeepLink.current;
    const next = requested && requested.projectId === project.id ? requested : { stage: 'media' as const };
    const href = studioHref(project.id, next.stage, 'panel' in next ? next.panel : undefined);
    pendingDeepLink.current = null;
    location.hash = href;
    setRoute(currentRoute(href));
    dialog.current?.close();
  }, [session, project]);
  useEffect(() => {
    // Legacy links remain valid but never display the wrong project. Replace rather than
    // push so back/forward operates on one canonical history entry per navigation.
    // An external hash change may arrive before this effect from the previous render.
    // Never overwrite that newer navigation with a stale normalization.
    const latest = currentRoute();
    if (JSON.stringify(latest) !== JSON.stringify(locationRoute)) return;
    if (route.stage !== 'projects' && route.projectId) {
      const href = studioHref(route.projectId, route.stage, route.panel);
      if (location.hash !== href) {
        history.replaceState(null, '', href);
        setRoute(currentRoute(href));
      }
    } else if (!location.hash) {
      history.replaceState(null, '', '#/projects');
    }
  }, [locationRoute, project?.id]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (project && !saved) e.preventDefault();
    };
    const key = (e: KeyboardEvent) => {
      if (
        !(e.ctrlKey || e.metaKey) ||
        e.key.toLowerCase() !== 's' ||
        home ||
        document.querySelector('dialog[open]')
      )
        return;
      e.preventDefault();
      if (!locked && !e.repeat) void saveProject(e.shiftKey);
    };
    window.addEventListener('beforeunload', warn);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('beforeunload', warn);
      window.removeEventListener('keydown', key);
    };
  }, [home, locked, project, saved, saveProject]);
  useEffect(() => {
    if (!native || !projectPath || !project || saved || locked || autosaveFailed) return;
    const timer = setTimeout(() => {
      void autosave();
    }, 2000);
    return () => clearTimeout(timer);
  }, [project, projectPath, saved, locked, autosave, autosaveFailed]);
  const mayReplace = (prepareOnly = false) => {
    const state = useProject.getState();
    if (state.busy || state.autosaving || state.recovery) return false;
    if (!state.project) return true;
    const {mutable, immutable} = projectReplacementJobs(state.project.id);
    if (mutable.length) {
      useProject.setState({error: `Cannot close or switch this project while ${mutable.map(job=>job.label).join(', ')} ${mutable.length===1?'is':'are'} active. Finish the operation or use Jobs to request a supported stop first.`});
      return false;
    }
    // Opening a picker or project setup does not replace the project. Run all
    // confirmations immediately before actual replacement, including after browser selection.
    if (prepareOnly) return true;
    if (!state.saved && !window.confirm('Continue without saving your current changes?')) return false;
    if (immutable.length && !window.confirm(`${immutable.map(job=>job.label).join(', ')} will continue in the background from the existing snapshot. You can monitor or stop it in Jobs. Continue switching or closing this project?`)) return false;
    return true;
  };
  const closeProject = async () => {
    if (!mayReplace() || !(await closeProjectSession())) return;
    pendingDeepLink.current = null;
    location.hash = '#/projects';
    setRoute({ stage: 'projects' });
  };
  const open = () => {
    if (mayReplace(!native)) {
      if (native) void openProject();
      else file.current?.click();
    }
  };
  const start = (canvas: string) => {
    if (!mayReplace(true)) return;
    setFormat(canvas);
    setName('Untitled project');
    setFps(30);
    useProject.setState({ error: '' });
    dialog.current?.showModal();
    dialog.current?.querySelector('input')?.select();
  };
  return (
    <div className="studio-shell">
      <header className="studio-head">
        <a className="brand" href="#/projects" aria-label="StudioCut projects">
          <span className="brand-icon">
            <Scissors size={19} />
          </span>
          StudioCut<span className="ai-badge">AI</span>
        </a>
        {!home && project && (
          <div className="file-title">
            <strong title={projectPath ?? project.name}>{project.name}</strong>
            <small>{autosaving ? 'Saving…' : saved ? 'Saved' : 'Unsaved changes'}</small>
          </div>
        )}
        <div className="file-actions">
          <SettingsModal />
          <JobTray />
          {!home && (
            <>
              <button
                className="button secondary"
                disabled={locked}
                title="Ctrl / ⌘ S"
                onClick={() => void saveProject()}
              >
                {native ? <Save size={15} /> : <Download size={15} />}
                {native ? 'Save' : 'Download project'}
              </button>
              {native && projectPath && (
                <button className="button secondary" disabled={locked} onClick={() => void saveProject(true)}>
                  Save as…
                </button>
              )}
              <span ref={exportControl}><ExportModal /></span>
              <button className="icon-button" disabled={locked} aria-label="Close project session" title="Close project session" onClick={closeProject}><X size={16} /></button>
            </>
          )}
        </div>
      </header>
      {recovery && (
        <div className="recovery-banner" role="alert">
          <div>
            <strong>Newer backup found</strong>
            <p>
              Saved {new Date(recovery.backupModifiedMs).toLocaleString()}. Choose which version to keep before
              editing.
            </p>
          </div>
          <div className="recovery-actions">
            <button className="button primary" disabled={busy} onClick={() => void recoverProject()}>
              Recover backup
            </button>
            <button className="button secondary" disabled={busy} onClick={() => void discardRecovery()}>
              Discard backup
            </button>
          </div>
        </div>
      )}
      <div className="studio-content" inert={!!recovery}>
        {home && (
          <Projects
            requested={route.stage === 'projects' ? route.requested : undefined}
            close={closeProject}
            create={start}
            open={open}
            recent={(path) => {
              if (mayReplace()) void openProjectByPath(path);
            }}
          />
        )}
        {project && (
          <div hidden={home} className="editor-host">
            <Studio key={session} openExport={() => exportControl.current?.querySelector('button')?.click()} route={route.stage === 'projects' ? { stage: 'media', projectId: project.id } : route} />
          </div>
        )}
      </div>
      <footer className="studio-status">
        <span>{native ? 'Desktop' : 'Browser preview'}</span>
        {error ? <div role="alert">{error}</div> : <div role="status">{busy ? 'Working…' : message}</div>}
        {error && (
          <button
            className="icon-button"
            aria-label="Dismiss error"
            onClick={() => useProject.setState({ error: '' })}
          >
            <X size={15} />
          </button>
        )}
      </footer>
      <input
        ref={file}
        aria-label="Open project file"
        type="file"
        accept=".studiocut"
        hidden
        onChange={(e) => {
          const selected = e.target.files?.[0];
          if (selected && mayReplace()) void openProject(selected);
          e.target.value = '';
        }}
      />
      <dialog ref={dialog} className="project-dialog" aria-label="Create a project">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!mayReplace()) return;
            const [w, h] = format.split('x').map(Number);
            await createProject(name.trim(), w, h, fps);
          }}
        >
          <div className="dialog-heading">
            <span className="eyebrow">PROJECT SETUP</span>
            <button
              type="button"
              className="icon-button"
              aria-label="Close dialog"
              onClick={() => dialog.current?.close()}
            >
              <X size={19} />
            </button>
          </div>
          <h2>Create a project</h2>
          <p>Your original files always stay untouched.</p>
          <label htmlFor="project-name">Project name</label>
          <input
            id="project-name"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={120}
            required
          />
          <div className="form-row">
            <div>
              <label htmlFor="resolution">Canvas size</label>
              <select id="resolution" value={format} onChange={(e) => setFormat(e.target.value)}>
                <option value="1920x1080">1920 × 1080 · Landscape</option>
                <option value="1080x1920">1080 × 1920 · Portrait</option>
                <option value="3840x2160">3840 × 2160 · 4K</option>
                <option value="1080x1080">1080 × 1080 · Square</option>
              </select>
            </div>
            <div>
              <label htmlFor="frame-rate">Frame rate</label>
              <select id="frame-rate" value={fps} onChange={(e) => setFps(Number(e.target.value))}>
                {[24, 25, 30, 50, 60].map((f) => (
                  <option key={f} value={f}>
                    {f} fps
                  </option>
                ))}
              </select>
            </div>
          </div>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <button className="button primary create-submit" disabled={busy || !name.trim()} type="submit">
            Create project
            <ArrowRight size={16} />
          </button>
          <span className="dialog-note">
            <LockKeyhole size={12} />
            Save once to enable desktop autosave.
          </span>
        </form>
      </dialog>
    </div>
  );
}
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
