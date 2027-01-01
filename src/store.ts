import { create } from 'zustand';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { releaseAttachments } from './playback';
import { validateProject, validateRenderChange, createSceneAsset, updateSceneAsset, sceneAssetsChanged, MAX_PROJECT_BYTES, type RenderSettings, type Project, type Marker } from './project';
import { addCaptions, rippleDelete } from './analysis';
import { compileEdl } from './edl';
import { editTimeline, emptyHistory, remember, travel, newId, type Edit, type History } from './timeline';
import { addRecentProject } from './preferences';
import type { Scene3D } from './scene3d';

export const native = isTauri();
export type RecoveryInfo = { backupPath: string; backupModifiedMs: number; projectModifiedMs: number };
type State = {
  session: number;
  autosaveFailed: boolean;
  project: Project | null;
  saved: boolean;
  busy: boolean;
  message: string;
  error: string;
  projectPath: string | null;
  autosaving: boolean;
  recovery: RecoveryInfo | null;
  history: History;
  frame: number;
  playing: boolean;
  selected: string | null;
  setRenderSettings: (settings: RenderSettings, projectId: string, revision: number) => Promise<void>;
  seek: (frame: number) => void;
  replaceTracks: (tracks: import('./timeline').Track[], projectId: string, revision: number) => Promise<void>;
  edit: (edit: Edit) => Promise<void>;
  undo: (redo?: boolean) => Promise<void>;
  applyEdl: (edl: import('./edl').Edl) => Promise<boolean>;
  applyAnalysis: (
    action:
      | { type: 'cuts'; cuts: import('./analysis').Cut[] }
      | {
          type: 'captions';
          clipId: string;
          transcript: import('./analysis').Transcript;
          preset: import('./timeline').CaptionPreset;
        },
    projectId: string,
    revision: number,
  ) => Promise<void>;
  closeProject: () => Promise<boolean>;
  createProject: (name: string, width: number, height: number, fps: number) => Promise<boolean>;
  openProject: (file?: File) => Promise<void>;
  openProjectByPath: (path: string) => Promise<void>;
  saveProject: (saveAs?: boolean) => Promise<void>;
  autosave: () => Promise<void>;
  recoverProject: () => Promise<void>;
  discardRecovery: () => Promise<void>;
  setMarkers: (markers: Marker[]) => Promise<void>;
  addMarker: (frame: number) => Promise<void>;
  removeMarker: (id: string) => Promise<void>;
  renameAsset: (assetId: string, name: string) => Promise<void>;
  removeAsset: (assetId: string) => Promise<void>;
  relinkAsset: (assetId: string, path: string) => Promise<void>;
  importMedia: (paths?: string[]) => Promise<void>;
  createScene3D: (name:string,scene:Scene3D,projectId?:string,revision?:number)=>Promise<boolean>;
  updateScene3D: (assetId:string,scene:Scene3D,projectId?:string,revision?:number)=>Promise<boolean>;
};
export const useProject = create<State>((set, get) => ({
  session: 0,
  autosaveFailed: false,
  project: null,
  saved: false,
  busy: false,
  message: '',
  error: '',
  projectPath: null,
  autosaving: false,
  recovery: null,
  history: emptyHistory(),
  frame: 0,
  playing: false,
  selected: null,
  seek: (frame) => set({ frame: Math.max(0, Math.round(frame)), playing: false }),
  setRenderSettings: async (settings, projectId, revision) => {
    const { project, history, busy, recovery } = get();
    if (!project || busy || recovery || project.id !== projectId || project.revision !== revision)
      throw new Error('Project changed or busy; retry the mix/reframe edit.');
    validateRenderChange(project, settings);
    set({ busy: true, playing: false, error: '' });
    try {
      const candidate = validateProject({ ...project, schemaVersion: Math.max(3, project.schemaVersion) as Project['schemaVersion'], revision: revision + 1, renderSettings: settings });
      const next = native ? validateProject(await invoke('set_render_settings', { projectId, revision, settings })) : candidate;
      set({ project: next, saved: false, history: remember(history, project), message: 'Project render decisions updated. Undo restores previous settings.' });
    } finally {
      set({ busy: false });
    }
  },
  replaceTracks: async (tracks, projectId, revision) => {
    const { project, history, busy } = get();
    if (!project || busy) throw new Error('Project is unavailable or busy.');
    if (project.id !== projectId || project.revision !== revision)
      throw new Error('Project changed; retry the finishing edit.');
    set({ busy: true, playing: false, error: '' });
    try {
      const candidate = validateProject({ ...project, schemaVersion: Math.max(6,project.schemaVersion) as Project['schemaVersion'], tracks, revision: revision + 1 });
      const next = native
        ? validateProject(await invoke('edit_timeline', { projectId, revision, tracks, undo: null }))
        : candidate;
      set({
        project: next,
        saved: false,
        history: remember(history, project),
        message: 'Finishing updated. Preview is approximate.',
      });
    } finally {
      set({ busy: false });
    }
  },
  applyEdl: async (edl) => {
    const { project, history, busy } = get();
    if (!project || busy) return false;
    set({ busy: true, playing: false, error: '' });
    try {
      if (!edl.operations.length) throw new Error('Proposal has no edits to apply.');
      const candidate = compileEdl(project, edl);
      const next = native ? validateProject(await invoke('director_apply', { edl })) : candidate;
      set({
        project: next,
        history: remember(history, project,sceneAssetsChanged(project,next)),
        saved: false,
        message: 'Approved proposal applied. Undo restores all edits together.',
        selected: null,
      });
      return true;
    } catch (error) {
      set({ error: String(error) });
      return false;
    } finally {
      set({ busy: false });
    }
  },
  edit: async (edit) => {
    const { project, history, busy } = get();
    if (!project || busy) return;
    set({ busy: true, playing: false, error: '' });
    try {
      const candidate = editTimeline(project, edit);
      const next = native
        ? validateProject(
            await invoke('edit_timeline', {
              projectId: project.id,
              revision: project.revision,
              tracks: candidate.tracks,
              undo: null,
            }),
          )
        : candidate;
      const added =
        edit.type === 'addClip'
          ? next.tracks
              .flatMap((t) => t.clips)
              .find(
                (c) =>
                  c.assetId === edit.assetId &&
                  c.start === edit.start &&
                  !project.tracks.some((t) => t.clips.some((old) => old.id === c.id)),
              )
          : undefined;
      set({
        project: next,
        saved: false,
        history: remember(history, project),
        ...(added ? { selected: added.id, frame: added.start } : edit.type === 'remove' ? { selected: null } : {}),
        message: added ? 'Clip added. Use Inspector to adjust it or Analysis for captions.' : 'Timeline updated.',
      });
    } catch (e) {
      set({ error: String(e) });
    } finally {
      set({ busy: false });
    }
  },
  applyAnalysis: async (action, projectId, revision) => {
    const { project, history, busy } = get();
    if (!project || busy) return;
    if (project.id !== projectId || project.revision !== revision) {
      set({ error: 'Project changed; run analysis again.' });
      return;
    }
    set({ busy: true, playing: false, error: '' });
    try {
      const candidate =
        action.type === 'cuts'
          ? rippleDelete(project, action.cuts)
          : addCaptions(project, action.clipId, action.transcript, action.preset);
      const args =
        action.type === 'cuts'
          ? { cuts: action.cuts }
          : { clipId: action.clipId, transcript: action.transcript, preset: action.preset };
      const next = native
        ? validateProject(
            await invoke(action.type === 'cuts' ? 'ripple_delete' : 'add_captions', {
              projectId,
              revision,
              ...args,
            }),
          )
        : candidate;
      set({
        project: next,
        history: remember(history, project),
        saved: false,
        selected: null,
        frame: 0,
        message:
          action.type === 'cuts'
            ? 'Cuts applied across all tracks · one undo · originals unchanged.'
            : 'Caption clips added · one undo.',
      });
    } catch (e) {
      set({ error: String(e) });
    } finally {
      set({ busy: false });
    }
  },
  undo: async (redo = false) => {
    const { project, history, busy } = get();
    if (!project || busy) return;
    set({ busy: true, playing: false, error: '' });
    try {
      const result = travel(project, history, redo ? 'redo' : 'undo');
      if (native)
        result.project = validateProject(
          await invoke('edit_timeline', {
            projectId: project.id,
            revision: project.revision,
            tracks: null,
            undo: !redo,
          }),
        );
      set({ ...result, saved: false, selected: null, message: redo ? 'Edit restored.' : 'Edit undone.' });
    } catch (e) {
      set({ error: String(e) });
    } finally {
      set({ busy: false });
    }
  },
  importMedia: async (paths) => {
    if (get().busy || get().recovery) return;
    if (!native) {
      set({ error: 'Media import requires the desktop app with FFmpeg and FFprobe installed.' });
      return;
    }
    set({ busy: true, playing: false, error: '', message: '' });
    try {
      const result = await invoke<{ project: Project; errors: string[] } | null>('import_media', {
        paths: paths ?? null,
      });
      if (result)
        set({
          project: validateProject(result.project),
          saved: false,
          message: `${result.project.assets.length} media assets indexed.`,
          error: result.errors.join('\n'),
        });
    } catch (e) {
      set({ error: String(e) });
    } finally {
      set({ busy: false });
    }
  },
  createScene3D: async (name,scene,projectId,revision) => {
    const {project,history,busy,recovery}=get();
    if(!project || busy || recovery || (projectId!==undefined && projectId!==project.id) ||
      (revision!==undefined && revision!==project.revision)){
      set({error:'Project changed or busy; reopen the Scene3D draft before creating it.'});return false;
    }
    set({busy:true,playing:false,error:''});
    try{
      const candidate=validateProject({...createSceneAsset(project,newId(),name,scene,Date.now()),revision:project.revision+1});
      const next=native?validateProject(await invoke('create_scene3d',{projectId:project.id,revision:project.revision,name,scene})):candidate;
      set({project:next,history:remember(history,project,true),saved:false,message:'Editable Scene3D source created. Place it on the timeline.'});
      return true;
    }catch(e){set({error:String(e)});return false;}
    finally{set({busy:false});}
  },
  updateScene3D: async (assetId,scene,projectId,revision) => {
    const {project,history,busy,recovery}=get();
    if(!project || busy || recovery || (projectId!==undefined && projectId!==project.id) ||
      (revision!==undefined && revision!==project.revision)){
      set({error:'Project changed or busy; reopen the Scene3D draft before updating it.'});return false;
    }
    set({busy:true,playing:false,error:''});
    try{
      const candidate=validateProject({...updateSceneAsset(project,assetId,scene),revision:project.revision+1});
      const next=native?validateProject(await invoke('update_scene3d',{projectId:project.id,revision:project.revision,assetId,scene})):candidate;
      set({project:next,history:remember(history,project,sceneAssetsChanged(project,next)),saved:false,message:'Scene3D updated. Undo restores the previous definition.'});
      return true;
    }catch(e){set({error:String(e)});return false;}
    finally{set({busy:false});}
  },
  closeProject: async () => {
    const { project, busy, autosaving, recovery } = get();
    if (!project || busy || autosaving || recovery) return false;
    set({ busy: true, playing: false, error: '' });
    try {
      if (native) await invoke('close_project', { projectId: project.id, revision: project.revision });
      set({ session: get().session + 1, project: null, projectPath: null, saved: true, autosaveFailed: false, history: emptyHistory(), selected: null, frame: 0, message: 'Project session closed.' });
      return true;
    } catch (error) {
      set({ error: String(error) });
      return false;
    } finally {
      set({ busy: false });
    }
  },
  createProject: async (name, width, height, fps) => {
    if (get().busy || get().autosaving || get().recovery) return false;
    set({ busy: true, playing: false, error: '', message: '' });
    try {
      const project = native
        ? validateProject(await invoke('create_project', { name, width, height, fps }))
        : validateProject({
            schemaVersion: 1,
            id: newId(),
            name: name.trim(),
            revision: 0,
            createdAt: Date.now(),
            settings: { width, height, fps, audioSampleRate: 48000 },
            assets: [],
            tracks: [],
            markers: [],
          });
      set({
        session: get().session + 1,
        autosaveFailed: false,
        project,
        saved: false,
        projectPath: null,
        recovery: null,
        history: emptyHistory(),
        frame: 0,
        selected: null,
        message: 'Project created. Import media to start editing.',
      });
      return true;
    } catch (e) {
      set({ error: String(e) });
      return false;
    } finally {
      set({ busy: false });
    }
  },
  openProject: async (file) => {
    if (get().busy || get().autosaving || get().recovery) return;
    set({ busy: true, playing: false, error: '', message: '' });
    try {
      let data: unknown;
      let openedPath: string | null = null;
      if (native) {
        const opened = await invoke<{ project: Project; path: string } | null>('open_project');
        if (opened) {
          data = opened.project;
          openedPath = opened.path;
        }
      } else {
        if (!file) return;
        if (file.size > MAX_PROJECT_BYTES) throw new Error('Project file exceeds 4 MiB.');
        data = JSON.parse(await file.text());
      }
      if (data) {
        const project = validateProject(data);
        set({
          session: get().session + 1,
          autosaveFailed: false,
          project,
          saved: true,
          projectPath: openedPath,
          recovery: null,
          history: emptyHistory(),
          frame: 0,
          selected: null,
          message: native
            ? 'Project reopened.'
            : 'Project reopened. Browser playback needs local files reattached.',
        });
        if (openedPath) {
          addRecentProject(openedPath, project.name);
          const found = await invoke<RecoveryInfo | null>('check_recovery', { path: openedPath });
          if (found) set({ recovery: found });
        }
      }
    } catch (e) {
      set({ error: String(e) });
    } finally {
      set({ busy: false });
    }
  },
  openProjectByPath: async (path) => {
    if (get().busy || get().autosaving || get().recovery || !native) return;
    set({ busy: true, playing: false, error: '', message: '' });
    try {
      const project = validateProject(await invoke('open_project_path', { path }));
      set({
        session: get().session + 1,
        autosaveFailed: false,
        project,
        saved: true,
        projectPath: path,
        recovery: null,
        history: emptyHistory(),
        frame: 0,
        selected: null,
        message: 'Project reopened.',
      });
      addRecentProject(path, project.name);
      const found = await invoke<RecoveryInfo | null>('check_recovery', { path });
      if (found) set({ recovery: found });
    } catch (e) {
      set({ error: String(e) });
    } finally {
      set({ busy: false });
    }
  },
  saveProject: async (saveAs = false) => {
    const { project, projectPath, busy, autosaving, recovery } = get();
    if (!project || busy || autosaving || recovery) return;
    set({ busy: true, error: '' });
    try {
      validateProject(project);
      if (native) {
        const path = await invoke<string | null>(projectPath && !saveAs ? 'save_project_silent' : 'save_project');
        if (path) {
          addRecentProject(path, project.name);
          set({
            saved: get().project === project,
            autosaveFailed: false,
            projectPath: path,
            recovery: null,
            message: `Saved to ${path}`,
          });
        }
      } else {
        const url = URL.createObjectURL(
          new Blob([JSON.stringify(project, null, 2)], { type: 'application/json' }),
        );
        const a = document.createElement('a');
        a.href = url;
        a.download = `${project.name.replace(/[^a-z0-9_-]/gi, '_')}.studiocut`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        set({
          saved: true,
          message: 'Project downloaded. Media stays at its original location; undo history is session-only.',
        });
      }
    } catch (e) {
      set({ error: String(e) });
    } finally {
      set({ busy: false });
    }
  },
  autosave: async () => {
    const { project, saved, busy, autosaving, projectPath, recovery, session } = get();
    if (!native || !project || !projectPath || saved || busy || autosaving || recovery) return;
    set({ autosaving: true });
    try {
      const path = await invoke<string | null>('save_project_silent');
      if (!path) throw new Error('Save the project manually to choose a file.');
      // Edits remain enabled while Rust writes its snapshot. A completion
      // only acknowledges the exact revision that started this save.
      if (get().project === project && get().projectPath === projectPath) {
        set({ saved: true, autosaveFailed: false, message: 'Autosaved.' });
      }
    } catch (e) {
      if (get().session === session && get().projectPath === projectPath)
        set({ autosaveFailed: true, error: `Autosave failed. Your edits are still open. Save manually or use Save as. ${String(e)}` });
    } finally {
      set({ autosaving: false });
    }
  },
  recoverProject: async () => {
    const { projectPath, busy } = get();
    if (!native || !projectPath || busy) return;
    set({ busy: true, error: '' });
    try {
      const project = validateProject(await invoke('recover_project', { path: projectPath }));
      set({
        session: get().session + 1,
        autosaveFailed: false,
        project,
        saved: false,
        recovery: null,
        history: emptyHistory(),
        frame: 0,
        selected: null,
        message: 'Recovered the autosave backup. Save to keep it; if the disk version changed, use Save as to preserve both.',
      });
    } catch (e) {
      set({ error: String(e) });
    } finally {
      set({ busy: false });
    }
  },
  discardRecovery: async () => {
    const { projectPath } = get();
    if (!native || !projectPath) {
      set({ recovery: null });
      return;
    }
    set({ busy: true, error: '' });
    try {
      await invoke('discard_recovery', { path: projectPath });
      set({ recovery: null });
    } catch (e) {
      set({ error: String(e) });
    } finally {
      set({ busy: false });
    }
  },
  // Markers and asset renames go through Rust so the workspace copy (the
  // one that gets saved) stays in sync; browser preview edits locally.
  setMarkers: async (markers) => {
    const { project, busy } = get();
    if (!project || busy) return;
    set({ busy: true, error: '' });
    try {
      const next = native
        ? validateProject(await invoke('set_markers', { markers }))
        : validateProject({
            ...structuredClone(project),
            schemaVersion: Math.max(6,project.schemaVersion) as Project['schemaVersion'],
            markers,
            revision: project.revision + 1,
          });
      set({ project: next, saved: false, message: 'Marker updated.' });
    } catch (e) {
      set({ error: String(e) });
    } finally {
      set({ busy: false });
    }
  },
  addMarker: async (frame) => {
    const { project } = get();
    if (!project) return;
    const label = `Marker ${project.markers.length + 1}`;
    await get().setMarkers(
      [...project.markers, { id: newId(), frame: Math.max(0, Math.round(frame)), label }].sort(
        (a, b) => a.frame - b.frame,
      ),
    );
  },
  removeMarker: async (id) => {
    const { project } = get();
    if (!project) return;
    await get().setMarkers(project.markers.filter((m) => m.id !== id));
  },
  renameAsset: async (assetId, name) => {
    const { project, busy,history } = get();
    if (!project || busy) return;
    set({ busy: true, error: '' });
    try {
      const next = native
        ? validateProject(await invoke('rename_asset', { assetId, name }))
        : validateProject({
            ...structuredClone(project),
            assets: project.assets.map((a) => (a.id === assetId ? { ...a, name: name.trim() } : a)),
            revision: project.revision + 1,
          });
      set({ project: next, saved: false, ...(sceneAssetsChanged(project,next)?{history:remember(history,project,true)}:{}),message: 'Media renamed.' });
    } catch (e) {
      set({ error: String(e) });
    } finally {
      set({ busy: false });
    }
  },
  removeAsset: async (assetId) => {
    const { project, busy,history } = get();
    if (!project || busy) return;
    set({ busy: true, error: '' });
    try {
      const next = native
        ? validateProject(await invoke('remove_asset', { assetId }))
        : (() => {
            if (project.tracks.flatMap((t) => t.clips).some((c) => c.assetId === assetId))
              throw new Error('Remove the clips that use this media first');
            return validateProject({
              ...structuredClone(project),
              assets: project.assets.filter((a) => a.id !== assetId),
              revision: project.revision + 1,
            });
          })();
      set({ project: next, saved: false, ...(sceneAssetsChanged(project,next)?{history:remember(history,project,true)}:{}),message: 'Media removed from the project. Original file untouched.' });
    } catch (e) {
      set({ error: String(e) });
    } finally {
      set({ busy: false });
    }
  },
  relinkAsset: async (assetId, path) => {
    const { project, busy } = get();
    if (!project || busy || !native) return;
    if(project.assets.some(a=>a.id===assetId && a.kind==='scene3d')) {set({error:'Scene3D is embedded; edit its definition instead of relinking a file.'});return;}
    set({ busy: true, error: '' });
    try {
      const next = validateProject(await invoke('relink_asset', { assetId, path }));
      set({ project: next, saved: false, message: 'Media relinked to the new location.' });
    } catch (e) {
      set({ error: String(e) });
    } finally {
      set({ busy: false });
    }
  },
}));

if (!native) useProject.subscribe((now, prev) => {
  if (now.session !== prev.session) releaseAttachments(new Set());
  else if (now.project?.assets !== prev.project?.assets && (now.project?.assets.length ?? 0) < (prev.project?.assets.length ?? 0))
    releaseAttachments(new Set(now.project?.assets.map(a=>a.id)));
});
