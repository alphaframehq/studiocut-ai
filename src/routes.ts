/** Canonical project-scoped hash routes work both in the desktop WebView and on static hosting. */
export const stages = ['media', 'director', 'edit', 'finish', 'review', 'deliver'] as const;
export type Stage = (typeof stages)[number];
export const panelStage = {
  analysis: 'edit', proxies: 'media', audio: 'finish', scopes: 'finish', scene3d: 'finish',
  connections: 'director', mcp: 'director',
} as const;
export type Panel = keyof typeof panelStage;
export type StudioRoute = { stage: Stage; projectId: string | null; panel?: Panel };
export type Route = StudioRoute | { stage: 'projects'; requested?: string };
export function studioHref(projectId: string, stage: Stage, panel?: Panel) {
  return `#/studio/${encodeURIComponent(projectId)}/${stage}${panel ? `?panel=${panel}` : ''}`;
}
export function currentRoute(hash = location.hash): Route {
  const [path, query] = hash.replace(/^#/, '').split('?');
  const parts = path.split('/').filter(Boolean);
  if (parts.length === 3 && parts[0] === 'studio' && stages.includes(parts[2] as Stage)) {
    try {
      const projectId = decodeURIComponent(parts[1]);
      const stage = parts[2] as Stage;
      const panel = new URLSearchParams(query).get('panel') as Panel | null;
      return { stage, projectId, ...(panel && Object.hasOwn(panelStage, panel) && panelStage[panel] === stage ? { panel } : {}) };
    } catch { return { stage: 'projects' }; }
  }
  if (parts.length === 1) {
    const name = parts[0];
    if (stages.includes(name as Stage)) return { stage: name as Stage, projectId: null };
    if (name === 'inspector') return { stage: 'finish', projectId: null };
    if (Object.hasOwn(panelStage, name)) return { stage: panelStage[name as Panel], projectId: null, panel: name as Panel };
  }
  return { stage: 'projects' };
}
export function routeForProject(route: Route, id: string | undefined): Route {
  if (route.stage === 'projects') return route;
  if (!id || (route.projectId && id !== route.projectId)) return { stage: 'projects', requested: route.projectId ?? undefined };
  return { ...route, projectId: id };
}
