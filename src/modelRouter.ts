import {
  modelSupportsVision,
  readinessKey,
  roleNames,
  validateRoute,
  type DirectorConfig,
  type ReadinessByConfig,
  type RoleRoutes,
} from './directorRuntime';

export type Limits = { calls: number; tokens: number };
export type Task = 'director' | 'crew' | 'titles' | 'assembly' | 'dialogue';
export type Installed = { name: string; bytes: number; parameterSize?: string | null };
export type Inventory = { availableMib: number | null; models: Installed[]; error: string | null };
export type Row = { role: string; config: DirectorConfig };
export type Options = {
  primary: DirectorConfig;
  saved: RoleRoutes;
  task: Task;
  limits: Limits;
  readiness: ReadinessByConfig;
  inventory: Inventory | null;
  frames: boolean;
};
export type Suggestion = { rows: Row[]; reason: string };
export const localEndpoint = 'http://127.0.0.1:11434/api/chat';
export const defaultLimits: Limits = { calls: 3, tokens: 24576 };
const limitsKey = (id: string) => 'studiocut.director.limits.' + id;

function valid(l: Limits) {
  return (
    l &&
    Number.isInteger(l.calls) &&
    l.calls >= 0 &&
    l.calls <= 3 &&
    Number.isInteger(l.tokens) &&
    l.tokens >= 256 &&
    l.tokens <= 24576
  );
}
export function readLimits(id: string): Limits {
  try {
    const raw = localStorage.getItem(limitsKey(id));
    if (raw === null) return defaultLimits;
    const saved = JSON.parse(raw);
    if (valid(saved)) return { calls: saved.calls, tokens: saved.tokens };
  } catch {
    /* A damaged preference must never relax a previous limit. */
  }
  return { ...defaultLimits, calls: 0 };
}
export function saveLimits(id: string, limits: Limits) {
  if (!valid(limits)) return false;
  try {
    localStorage.setItem(limitsKey(id), JSON.stringify(limits));
    return true;
  } catch {
    return false;
  }
}

export function usage(rows: Row[]) {
  const external = rows.filter((r) => r.config.provider !== 'ollama');
  return { calls: external.length, tokens: external.reduce((t, r) => t + r.config.maxTokens, 0) };
}
export function budgetError(rows: Row[], limits: Limits) {
  if (!valid(limits)) return 'Check API call and output token limits.';
  const { calls, tokens } = usage(rows);
  if (calls && !limits.calls)
    return 'Local only. Select an installed Ollama model or draft a local assembly.';
  if (calls > limits.calls)
    return 'This route needs ' + calls + ' API calls. Reduce the passes or review your limit.';
  if (tokens > limits.tokens)
    return 'This route exceeds the API output token limit. Reduce tokens or use the router.';
  return '';
}

// A conservative admission estimate, not measured runtime or GPU memory.
export function requiredMib(bytes: number) {
  return Math.ceil((bytes * 2) / 1048576) + 2048;
}
export function fits(inv: Inventory, model: Installed) {
  return (
    !inv.error &&
    inv.availableMib !== null &&
    Number.isSafeInteger(inv.availableMib) &&
    Number.isSafeInteger(model.bytes) &&
    model.bytes > 0 &&
    inv.availableMib >= requiredMib(model.bytes) &&
    typeof model.name === 'string' &&
    !!model.name.trim() &&
    model.name.length <= 200 &&
    !/cloud|@|embed|[\x00-\x1f]/i.test(model.name)
  );
}

// Routing heuristic only. Manual selection remains available for custom models.
export function titlesOnly(model: Installed) {
  const size = model.parameterSize?.match(/^(\d+(?:\.\d+)?)\s*([mb])$/i)
    ?? model.name.match(/:(\d+(?:\.\d+)?)([mb])(?:-|$)/i);
  if (!size) return false;
  return Number(size[1]) < (size[2].toLowerCase() === 'm' ? 1000 : 1);
}

export function recommend(o: Options): Suggestion {
  const none = (reason: string) => ({ rows: [], reason });
  if (o.task === 'assembly') return none('Use the local assembly engine. No model or API call needed.');
  if (o.task === 'dialogue')
    return none('Open Analysis to transcribe a selected clip. Upload approval is separate.');
  if (!valid(o.limits)) return none('Choose valid API limits first.');
  const eligible = (c: DirectorConfig | undefined, visual: boolean) => {
    if (!c || c.provider === 'ollama') return false;
    try {
      validateRoute(c);
    } catch {
      return false;
    }
    const f = o.readiness[readinessKey(c)];
    return (
      f?.configuration.state === 'ready' &&
      f.credential.state === 'ready' &&
      f.availability.state !== 'blocked' &&
      (!visual || (f.acceptsFrames && modelSupportsVision(c.provider, c.model)))
    );
  };
  const candidates = o.inventory?.models.filter((m) => fits(o.inventory!, m)) ?? [];
  const local = candidates
    .filter((m) => o.task === 'titles' || !titlesOnly(m))
    .sort((a, b) => a.bytes - b.bytes)[0];
  const canUseLocal = !!local;
  const roles = o.task === 'crew' ? [...roleNames] : ([o.task === 'titles' ? 'Titles' : 'Director'] as const);
  const rows: Row[] = [];
  let remaining = Math.min(o.limits.calls, Math.floor(o.limits.tokens / 256));
  for (const [index, role] of roles.entries()) {
    const visual = index === 0 && o.task !== 'titles' && o.frames;
    const preferred = role === 'Director' || role === 'Titles' ? undefined : o.saved[role];
    const api = [preferred, o.primary, ...roleNames.map((r) => o.saved[r])].find((c) => eligible(c, visual));
    const heavy = index === 0 && o.task !== 'titles';
    if (remaining && api && (visual || heavy || !canUseLocal)) {
      rows.push({ role, config: { ...api } });
      remaining--;
    } else if (local && !visual) {
      rows.push({
        role,
        config: {
          provider: 'ollama',
          model: local.name,
          endpoint: localEndpoint,
          maxTokens: o.task === 'titles' ? 1024 : 4096,
        },
      });
    } else if (visual) {
      return none(
        'Sampled frames need a configured vision API and one allowed call. Disable frames to use local text.',
      );
    } else if (!local && candidates.length) {
      return none(
        'The models that fit are suggested for titles only. Choose a larger edit model, an allowed API route or local assembly.',
      );
    } else {
      return none(
        !o.limits.calls
          ? 'Local only. Check local tools for a model that fits, or use local assembly.'
          : 'No complete route fits. Check credentials and local tools, raise the limit or choose a single pass.',
      );
    }
  }
  const external = usage(rows).calls;
  for (const r of rows)
    if (r.config.provider !== 'ollama')
      r.config.maxTokens = Math.min(r.config.maxTokens, Math.floor(o.limits.tokens / external));
  return {
    rows,
    reason:
      external === rows.length
        ? 'Configured API for the requested work. Account access and price need provider confirmation.'
        : external
          ? 'Picture uses the API. Text-only passes use the smallest eligible local model.'
          : 'Text and metadata only. The smallest eligible local model handles this task.',
  };
}
