import { compileEdl, type Edl } from './edl';
import type { Project } from './project';

export type Provider =
  'gemini' | 'openai' | 'claude' | 'groq' | 'openrouter' | 'compatible' | 'ollama' | 'bedrock' | 'vertex';
export type DirectorConfig = { provider: Provider; model: string; endpoint: string; maxTokens: number };
export const roleNames = ['Picture editor', 'Sound & color', 'Continuity editor'] as const;
export type CrewRole = (typeof roleNames)[number];
export type RoleRoutes = Partial<Record<CrewRole, DirectorConfig>>;

// Adapter capabilities, not proof that a particular account/model is accessible.
export const providerManifest = {
  gemini: { location: 'cloud', protocol: 'GenerateContent', vision: 'model-dependent' },
  openai: { location: 'cloud', protocol: 'Responses / Chat Completions', vision: 'model-dependent' },
  claude: { location: 'cloud', protocol: 'Messages', vision: 'metadata-only' },
  groq: { location: 'cloud', protocol: 'Chat Completions', vision: 'metadata-only' },
  openrouter: { location: 'cloud', protocol: 'Chat Completions', vision: 'metadata-only' },
  compatible: { location: 'external', protocol: 'Chat Completions', vision: 'metadata-only' },
  ollama: { location: 'local', protocol: 'Ollama chat', vision: 'metadata-only' },
  bedrock: { location: 'cloud', protocol: 'Converse', vision: 'metadata-only' },
  vertex: { location: 'cloud', protocol: 'GenerateContent', vision: 'metadata-only' },
} as const;

export function modelSupportsVision(provider: Provider, model: string): boolean {
  const id = model.trim().toLowerCase();
  if (provider === 'openai')
    return id === 'gpt-6.3-astra' ||
      ['gpt-4o', 'gpt-4.1', 'gpt-4-turbo', 'gpt-5', 'chatgpt-4o'].some((p) => id.startsWith(p));
  return provider === 'gemini' && id.startsWith('gemini-') && !id.includes('embedding');
}

export function capabilities(config: DirectorConfig) {
  return {
    ...providerManifest[config.provider],
    model: config.model,
    acceptsFrames: modelSupportsVision(config.provider, config.model),
    output: 'Validated edit proposal',
    tokenLimit: config.maxTokens,
    readiness: 'Configured, not live-verified',
  };
}

function validConfig(value: unknown): value is DirectorConfig {
  if (!value || typeof value !== 'object') return false;
  const c = value as DirectorConfig;
  if (!Object.prototype.hasOwnProperty.call(providerManifest, c.provider) ||
      typeof c.model !== 'string' || !c.model.trim() || c.model.length > 200 ||
      typeof c.endpoint !== 'string' || c.endpoint.length > 2048 ||
      !Number.isInteger(c.maxTokens) || c.maxTokens < 256 || c.maxTokens > 8192) return false;
  if (c.endpoint) {
    try {
      const u = new URL(c.endpoint);
      if (u.username || u.password || u.search || u.hash) return false;
      if (c.provider === 'ollama')
        return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
          && u.pathname === '/api/chat';
      if (u.protocol !== 'https:') return false;
    } catch { return false; }
  }
  return !['compatible', 'ollama', 'bedrock', 'vertex'].includes(c.provider) || !!c.endpoint;
}

export function validateRoute(config: DirectorConfig) {
  if (config?.provider === 'ollama' && /cloud|@|embed/i.test(config.model))
    throw new Error('Choose an installed local Ollama chat model. Cloud aliases cannot use a local route.');
  if (!validConfig(config)) throw new Error('Choose a model, valid endpoint and 256–8192 output tokens before assigning a role.');
}

export function resolveCrew(primary: DirectorConfig, routes: RoleRoutes, crew: boolean) {
  return crew ? roleNames.map((role) => ({ role, config: routes[role] ?? primary })) :
    [{ role: 'Director', config: primary }];
}

const routesKey = (id: string) => 'studiocut.crew.routes.' + id;
export function readRoutes(id: string): RoleRoutes {
  try {
    const value = JSON.parse(localStorage.getItem(routesKey(id)) || '{}');
    const routes: RoleRoutes = {};
    for (const role of roleNames) if (validConfig(value[role])) routes[role] = value[role];
    return routes;
  } catch { return {}; }
}
export function writeRoutes(id: string, routes: RoleRoutes) {
  try { localStorage.setItem(routesKey(id), JSON.stringify(routes)); return true; }
  catch { return false; }
}

export type CrewCheckpoint = { label: string; edl: Edl; proposalId: string; at: number };
const checkpointKey = (id: string) => 'studiocut.crew.checkpoint.' + id;
export function readCheckpoint(project: Project): CrewCheckpoint | null {
  try {
    const raw = localStorage.getItem(checkpointKey(project.id));
    if (!raw || raw.length > 262144) return null;
    const c = JSON.parse(raw) as CrewCheckpoint;
    if (typeof c.label !== 'string' || typeof c.proposalId !== 'string' ||
        !roleNames.some((role) => role === c.label) || !Number.isFinite(c.at) ||
        c.edl.projectId !== project.id || c.edl.baseRevision !== project.revision ||
        !c.edl.operations.length) return null;
    compileEdl(project, c.edl);
    return c;
  } catch { return null; }
}
export function writeCheckpoint(id: string, checkpoint: CrewCheckpoint | null) {
  try {
    if (!checkpoint) localStorage.removeItem(checkpointKey(id));
    else {
      const raw = JSON.stringify(checkpoint);
      if (raw.length > 262144) return false;
      localStorage.setItem(checkpointKey(id), raw);
    }
    return true;
  } catch { return false; }
}

// The monitor describes observed run transitions, not provider-reported progress.
export type MonitorState = 'Ready' | 'Waiting' | 'Working' | 'Blocked' | 'Failed' | 'Completed';
export type MonitorRow = {
  role: string; config: DirectorConfig; state: MonitorState; task: string;
  startedAt?: number; endedAt?: number; detail: string;
};
export function monitorRows(routes: { role: string; config: DirectorConfig }[], queued = false): MonitorRow[] {
  return routes.map(({ role, config }) => {
    try {
      validateRoute(config);
      return { role, config, state: queued ? 'Waiting' : 'Ready',
        task: queued ? 'Queued for its turn' : 'Awaiting run approval',
        detail: config.provider === 'ollama' ? 'Local endpoint; connection checked at request.' :
          'Configured; credentials and model access checked at request.' };
    } catch (e) {
      return { role, config, state: 'Blocked', task: 'Check setup', detail: String(e) };
    }
  });
}
export function transitionMonitor(rows: MonitorRow[], index: number, state: MonitorState, detail: string, now = Date.now()): MonitorRow[] {
  return rows.map((r, i) => i !== index ? r : {
    ...r, state, detail,
    task: state === 'Working' ? 'Requesting and validating edit draft' :
      state === 'Completed' ? 'Draft validated (not applied)' :
      state === 'Blocked' || state === 'Failed' ? 'Needs review' : r.task,
    ...(state === 'Working' ? { startedAt: now, endedAt: undefined } : {}),
    ...(state === 'Completed' || state === 'Failed' || state === 'Blocked' ? { endedAt: now } : {}),
  });
}
export function blockWaiting(rows: MonitorRow[], detail: string, now = Date.now()): MonitorRow[] {
  return rows.map(r => r.state === 'Waiting' || r.state === 'Ready' ? {
    ...r, state: 'Blocked', detail, task: 'Not started', endedAt: now,
  } : r);
}
export function failureState(message: string): 'Blocked' | 'Failed' {
  return /credential|HTTP (401|403|429)\b|license required|invalid provider endpoint|model and 256|model access/i.test(message)
    ? 'Blocked' : 'Failed';
}

export type ReadinessState = 'ready' | 'blocked' | 'unknown';
export type ReadinessFact = { state: ReadinessState; message: string };
export type DirectorReadiness = {
  configuration: ReadinessFact; credential: ReadinessFact; availability: ReadinessFact;
  credentialSource: 'session' | 'os' | 'environment' | 'notRequired' | null;
  acceptsFrames: boolean;
};
export type ReadinessByConfig = Record<string, DirectorReadiness>;
export const readinessKey = (config: DirectorConfig) => JSON.stringify(config);

const unknown = (message: string): ReadinessFact => ({state:'unknown', message});
export function offlineReadiness(config: DirectorConfig): DirectorReadiness {
  let configuration: ReadinessFact = unknown('Native adapter validation not checked yet.');
  try { validateRoute(config); }
  catch (e) { configuration = {state:'blocked', message:String(e)}; }
  return {
    configuration, credential: unknown('Presence requires the native credential store.'),
    availability: unknown('Account, provider/model availability and connectivity are not tested.'),
    credentialSource: null,
    acceptsFrames: modelSupportsVision(config.provider, config.model),
  };
}
export function isReadiness(value: unknown): value is DirectorReadiness {
  if (!value || typeof value !== 'object') return false;
  const r = value as DirectorReadiness;
  return [r.configuration,r.credential,r.availability].every(f =>
    !!f && ['ready','blocked','unknown'].includes(f.state) && typeof f.message === 'string') &&
    [null,'session','os','environment','notRequired'].includes(r.credentialSource) &&
    typeof r.acceptsFrames === 'boolean';
}
export const readinessBlocked = (r: DirectorReadiness) =>
  r.configuration.state === 'blocked' || r.credential.state === 'blocked';
export function readinessDetail(r: DirectorReadiness) {
  if (r.configuration.state === 'blocked') return r.configuration.message;
  if (r.credential.state === 'blocked') return r.credential.message;
  if (r.configuration.state === 'ready' && r.credential.state === 'ready') return 'Local setup ready to request. ' + r.availability.message;
  return 'Readiness unknown. ' + r.configuration.message + ' ' + r.credential.message;
}
