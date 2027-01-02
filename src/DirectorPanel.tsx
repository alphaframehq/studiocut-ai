import { useShallow } from 'zustand/react/shallow';
import { ModelRouterPanel, inspectLocal } from './ModelRouterPanel';
import { budgetError, fits, localEndpoint, readLimits, saveLimits, titlesOnly, type Row } from './modelRouter';
import { MemorySearch } from './MemorySearch';
import { DirectionFile } from './DirectionFile';
import { scenesFromMarkers } from './sequence';
import { Screening } from './Preview';
import { scanTargets, scanSequence, previewDecision, isolatedPauses, pauseDraft, sequenceContext, timecode } from './sequence';
import { useMemo, useEffect, useRef, useState } from 'react';
import { Channel, invoke } from '@tauri-apps/api/core';
import { native, useProject } from './store';
import type { Scene } from './analysis';
import { compileEdl, parseEdl, summarize, type Edl, type Operation } from './edl';
import {
  addDirectorHistory,
  buildLearnedPreferences,
  directorOpLabel,
  getCachedDirectorModels,
  getDirectorFeedback,
  getDirectorHistory,
  getDirectorModel,
  maybeUpdateStyleDnaFromFeedback,
  recordDirectorFeedback,
  recordPaceFeedback,
  recordPresetFeedback,
  resetDirectorFeedback,
  setCachedDirectorModels,
  setDirectorModel,
  type DirectorFeedback,
  type DirectorHistoryEntry,
  type DirectorListedModel,
} from './preferences';
import { fetchApiConnections, type ApiConnection } from './ApiConnectionsPanel';
import { LiveBrief } from './LiveBrief';
import {
  assemble,
  inspectShot,
  learn,
  passes,
  projectBrief,
  readMemory,
  roleBrief,
  writeMemory,
  type Evidence,
  type Memory,
} from './studioAgent';
import './director.css';
import { publishJob, type JobStatus } from './jobRegistry';
import { CrewFlow, readFlow, readGuidance, writeGuidance, builtInRoleInstructions, type FlowEvent, type Guidance, type AgentRole, type TaskReceipt, type StopReceipt, type NativeCrewEvent } from './crewFlow';
import { outboundCatalog, scopedProject, wholeProject, scopeLabel, validateScopedProposal, type ContextScope } from './directorScope';

import {
  capabilities, modelSupportsVision, readRoutes, writeRoutes, resolveCrew, roleNames,
  validateRoute, readCheckpoint, writeCheckpoint, monitorRows, transitionMonitor, blockWaiting, failureState,
  readinessKey, offlineReadiness, isReadiness, readinessBlocked, readinessDetail,
  type CrewRole, type RoleRoutes, type CrewCheckpoint, type MonitorRow, type Provider, type ReadinessByConfig, type DirectorConfig as Config,
} from './directorRuntime';

type Trace = {
  requestId: string;
  provider: string;
  model: string;
  latencyMs: number;
  contextBytes: number;
  usage: unknown;
  promptVersion: number;
  estimatedCost: number | null;
};
type ProposalPlan = { pace: string; cuts: string; captions: string; grade: string; music: string };
type Proposal = {
  id?: string;
  crewReceipt?: TaskReceipt;
  edl: Edl;
  trace?: Trace;
  text?: string;
  plan?: ProposalPlan;
  qaDropped?: { index: number; reason: string }[];
  diff?: { added: number; removed: number; changed: number };
  gradeSuggestion?: { brightness: number; contrast: number; saturation: number; cube: string | null };
  captionPreset?: string;
  visionFrames?: number;
  visionNote?: string | null;
};
// A listed model with the optional vision flag the backend reports.
// Older cached entries have no flag, so callers fall back to
// modelSupportsVision below. The backend type in preferences.ts is
// intentionally untouched; this local extension carries the flag.
type VisionListedModel = DirectorListedModel & { vision?: boolean };
type Continuing = { id: string; edl: Edl; summary: string };
type LoudnessResult = { integratedLufs: number; gainDb: number; targetLufs: number };
const providers: [Provider, string][] = [
  ['gemini', 'Gemini'],
  ['openai', 'OpenAI'],
  ['claude', 'Claude'],
  ['groq', 'Groq'],
  ['openrouter', 'OpenRouter'],
  ['compatible', 'OpenAI-compatible'],
  ['ollama', 'Local Ollama'],
  ['bedrock', 'AWS Bedrock'],
  ['vertex', 'GCP Vertex AI'],
];
const ROUGH_OP_TYPES = new Set<Operation['type']>(['trim', 'split', 'delete', 'ripple', 'move', 'jCut', 'lCut']);

type TitleSection = { title: string; body: string };
function parseTitleSections(text: string): TitleSection[] {
  const sections: TitleSection[] = [];
  let current: TitleSection | null = null;
  for (const line of text.split('\n')) {
    const header = line.match(/^##\s+(.+?)\s*$/);
    if (header) {
      current = { title: header[1], body: '' };
      sections.push(current);
      continue;
    }
    if (current) current.body += (current.body ? '\n' : '') + line;
  }
  return sections.map((s) => ({ title: s.title, body: s.body.trim() })).filter((s) => s.body.length > 0);
}

/** Map a plan's free-text pace to a Style DNA pace value. */
function mapPlanPace(paceText: string): 'preserve' | 'tight' | 'documentary' | 'shortform' {
  const lower = paceText.toLowerCase();
  if (lower.includes('tight')) return 'tight';
  if (lower.includes('short') || lower.includes('shortform')) return 'shortform';
  if (lower.includes('documentary')) return 'documentary';
  return 'preserve';
}

type RouterSetup = {
  config: Config;
  routes: RoleRoutes;
  crew: boolean;
  visionEnabled: boolean;
  pinsOnly: boolean;
};

export function DirectorPanel() {
  const { project, busy, applyEdl, selected } = useProject(useShallow(({ frame: _frame, ...rest }) => rest));
  const [memory, setMemory] = useState(() => readMemory(project?.id ?? ''));
  const [persisted, setPersisted] = useState(true);
  const [includeContext, setIncludeContext] = useState(false);
  const [scope, setScope] = useState<ContextScope>(wholeProject);
  const [scopeRevision, setScopeRevision] = useState(project?.revision ?? 0);
  const scopeKey = JSON.stringify(scope);
  function chooseScope(next: ContextScope) {
    setScope(next);
    setOrder([]);
    setScopeRevision(project?.revision ?? 0);
    setContext(null);
    setConsent(false);
    setContinuing(null);
  }
  const [crew, setCrew] = useState(false);
  const [flowEvents,setFlowEvents]=useState<FlowEvent[]>(()=>project?readFlow(project):[]);
  const [guidance,setGuidance]=useState<Guidance>(()=>readGuidance(project?.id??''));
  const [sessionGuidance,setSessionGuidance]=useState('');
  const [includeGuidance,setIncludeGuidance]=useState(false);
  const [guidanceWarning,setGuidanceWarning]=useState('');
  function changeGuidance(next:Guidance) {
    setGuidance(next);
    setGuidanceWarning(writeGuidance(project!.id,next)?'':'Guidance could not be saved. Keep each field within 600 UTF-8 bytes; edits are retained for this session.');
  }
  const [routes, setRoutes] = useState<RoleRoutes>(() => readRoutes(project?.id ?? ''));
  const [limits, setLimits] = useState(() => readLimits(project?.id ?? ''));
  const [priorSetup, setPriorSetup] = useState<RouterSetup | null>(null);
  const [monitor, setMonitor] = useState<MonitorRow[] | null>(null);
  const [routeWarning, setRouteWarning] = useState('');
  const [checkpoint, setCheckpoint] = useState<CrewCheckpoint | null>(() => project ? readCheckpoint(project) : null);
  const [sharePreferences, setSharePreferences] = useState(true);
  const [reports,setReports]=useState<Evidence[]>([]);
  const [scanning,setScanning]=useState(false);
  const [screening,setScreening]=useState(false);
  const [order,setOrder]=useState<string[]>([]);
  const namedScenes=useMemo(()=>project?scenesFromMarkers(project):[],[project]);
  const targets=useMemo(()=>project?scanTargets(project):[],[project]);
  const pauses=useMemo(()=>project?isolatedPauses(project,reports):[],[project,reports]);
  const [evidence, setEvidence] = useState<Evidence | null>(null);
  const [phase, setPhase] = useState('');
  const [log, setLog] = useState<string[]>([]);
  const [drafts, setDrafts] = useState<{ label: string; result: Proposal }[]>([]);
  const stop = useRef(false);
  const stopRun = useRef<(() => void) | null>(null);
  const review = useRef<HTMLElement>(null);
  const modelRequest = useRef(0);
  useEffect(
    () => () => {
      stop.current = true;
    },
    [],
  );
  function remember(next: Memory) {
    setMemory(next);
    setPersisted(writeMemory(project!.id, next));
  }
  const [mode, setMode] = useState<'wizard' | 'chat'>('wizard');
  const [step, setStep] = useState(1);
  const [config, setConfig] = useState<Config>({
    provider: 'gemini',
    model: getDirectorModel('gemini') || 'gemini-3.5-flash-lite',
    endpoint: '',
    maxTokens: 4096,
  });
  const [readiness, setReadiness] = useState<ReadinessByConfig>({});
  const [readinessEpoch, setReadinessEpoch] = useState(0);
  const [checkingReadiness, setCheckingReadiness] = useState(false);
  const readinessSequence = useRef(0);
  const [storage, setStorage] = useState<'os' | 'session'>('os');
  const key = useRef<HTMLInputElement>(null);
  const instructionRef = useRef<HTMLTextAreaElement>(null);
  const [instruction, setInstruction] = useState('');
  const [goal, setGoal] = useState('');
  const [style, setStyle] = useState('Preserve original pacing');
  const [consent, setConsent] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [proposalScopeKey, setProposalScopeKey] = useState(JSON.stringify(wholeProject));
  const [proposalId, setProposalId] = useState<string | null>(null);
  const [continuing, setContinuing] = useState<Continuing | null>(null);
  const [checked, setChecked] = useState<boolean[]>([]);
  const [pendingModifiedOp, setPendingModifiedOp] = useState<string | null>(null);
  const [roughCutApplied, setRoughCutApplied] = useState(false);
  const [polishUnlocked, setPolishUnlocked] = useState(false);
  const [learnedRecorded, setLearnedRecorded] = useState({ preset: false, pace: false });
  const [feedback, setFeedback] = useState<DirectorFeedback>(() => getDirectorFeedback());
  const [learningNote, setLearningNote] = useState('');
  const [loudness, setLoudness] = useState('');
  const [loudnessError, setLoudnessError] = useState('');
  const [context, setContext] = useState<{
    data: unknown;
    bytes: number;
    omittedAssets: number;
    omittedClips: number;
  } | null>(null);
  const [raw, setRaw] = useState('');
  const [messages, setMessages] = useState<{ role: string; text: string }[]>([]);
  const [models, setModels] = useState<VisionListedModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState('');
  const [modelsNote, setModelsNote] = useState('');
  const [visionEnabled, setVisionEnabled] = useState(false);
  const [pinsOnly, setPinsOnly] = useState(false);
  const [visionScenes, setVisionScenes] = useState<{ clipId: string; scenes: Scene[] } | null>(null);
  const [visionScenesLoading, setVisionScenesLoading] = useState(false);
  const [visionPreview, setVisionPreview] = useState('');
  const [modelMode, setModelMode] = useState<'list' | 'custom'>('list');
  const [customModel, setCustomModel] = useState('');
  const [titles, setTitles] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copiedSection, setCopiedSection] = useState<string | null>(null);
  const [history, setHistory] = useState<DirectorHistoryEntry[]>([]);
  const [hasKey, setHasKey] = useState(false);
  const [savedConnections, setSavedConnections] = useState<ApiConnection[]>([]);
  const [savedConnectionId, setSavedConnectionId] = useState('');
  const [connectionKeyNote, setConnectionKeyNote] = useState('');
  useEffect(() => {
    setConsent(false);
    setMemory(readMemory(project?.id ?? ''));
    setGuidance(readGuidance(project?.id??''));setSessionGuidance('');setIncludeGuidance(false);setGuidanceWarning('');
    setScope(wholeProject);
    setScopeRevision(project?.revision ?? 0);
    setRoutes(readRoutes(project?.id ?? ''));
    setLimits(readLimits(project?.id ?? ''));
    setPriorSetup(null);
    setMonitor(null);
    setCheckpoint(project ? readCheckpoint(project) : null);
    setContext(null);
    setProposal(null);
    setProposalId(null);
    setContinuing(null);
    setChecked([]);
    setPendingModifiedOp(null);
    setRoughCutApplied(false);
    setPolishUnlocked(false);
    setLearnedRecorded({ preset: false, pace: false });
    setTitles(null);
    setLoudness('');
    setLoudnessError('');
    setVisionScenes(null);
    setVisionPreview('');
  }, [project?.id]);
  useEffect(()=>{setFlowEvents(project?readFlow(project):[]);},[project?.id,project?.revision]);
  useEffect(() => {
    if (project) setHistory(getDirectorHistory(project.id));
  }, [project?.id]);
  useEffect(() => {
    setConsent(false);
    setHasKey(false);
    if (key.current) key.current.value = '';
  }, [config.provider, config.endpoint]);
  useEffect(() => {
    void refreshModels(config.provider, '', config.endpoint, false, config.model);
  }, []);
  // Fetch (or load from the 1h cache) the Director-model list for a
  // provider. Static lists (Claude/Bedrock) and the empty Vertex list come
  // back with a note; Ollama needs no key.
  async function refreshModels(
    p: Provider,
    keyValue: string,
    endpointValue: string,
    bypassCache: boolean,
    currentModel: string,
  ) {
    const request = ++modelRequest.current;
    if (!native) return;
    setModelsError('');
    setModelsNote('');
    const needsKey = !['ollama', 'claude', 'bedrock', 'vertex'].includes(p);
    if (needsKey && !keyValue) {
      applyModels([], currentModel, null);
      setModelsNote('Enter an API key, then refresh the model list.');
      return;
    }
    if (!bypassCache) {
      const cached = getCachedDirectorModels(p);
      if (cached) {
        applyModels(cached.models, currentModel, null);
        return;
      }
    }
    setModelsLoading(true);
    try {
      const found = await invoke<{ models: VisionListedModel[]; note: string | null }>('list_director_models', {
        request: { provider: p, apiKey: keyValue, endpoint: endpointValue },
      });
      if (request !== modelRequest.current) return;
      setCachedDirectorModels(p, found.models);
      if (found.note) setModelsNote(found.note);
      applyModels(found.models, currentModel, found.note);
    } catch (error) {
      if (request === modelRequest.current) setModelsError(String(error));
    } finally {
      setModelsLoading(false);
    }
  }
  // Keep the currently selected model visible even if the provider no
  // longer lists it (e.g. a custom or retired id).
  function applyModels(found: VisionListedModel[], current: string, note: string | null) {
    const list =
      current && !found.some((m) => m.id === current)
        ? [{ id: current, recommended: false, note: null }, ...found]
        : found;
    setModels(list);
    if (!list.length && !note) setModelsNote('No chat models returned for this provider.');
  }
  function changeProvider(p: Provider) {
    const persisted =
      getDirectorModel(p) || (p === 'openai' ? 'gpt-6.3-astra' : p === 'gemini' ? 'gemini-3.5-flash-lite' : '');
    setConfig({
      provider: p,
      model: persisted,
      endpoint: p === 'ollama' ? 'http://127.0.0.1:11434/api/chat' : '',
      maxTokens: 4096,
    });
    setVisionEnabled(false);
    setVisionScenes(null);
    setVisionPreview('');
    setModels([]);
    setModelsError('');
    setModelsNote('');
    setModelMode('list');
    setCustomModel('');
    setSavedConnectionId('');
    setConnectionKeyNote('');
    if (p === 'compatible' && native)
      void fetchApiConnections()
        .then(setSavedConnections)
        .catch(() => setSavedConnections([]));
    void refreshModels(p, '', p === 'ollama' ? 'http://127.0.0.1:11434/api/chat' : '', false, persisted);
  }
  // Fill the endpoint (and the key, only if the backend returns one) from
  // a saved connection. This is an explicit pick: nothing is switched
  // automatically, and the manual URL/key fields keep working.
  function pickSavedConnection(id: string) {
    setSavedConnectionId(id);
    setConnectionKeyNote('');
    if (!id) return;
    const connection = savedConnections.find((c) => c.id === id);
    if (!connection) return;
    setConfig((c) => ({ ...c, endpoint: connection.baseUrl }));
    const returnedKey = (connection as { key?: string }).key;
    if (returnedKey && key.current) {
      key.current.value = returnedKey;
      setHasKey(true);
    } else {
      setConnectionKeyNote(
        'The key for this connection is stored by the app and is not shown here. Re-enter the key below if this request needs one.',
      );
    }
  }
  function pickModel(id: string) {
    if (id === '__custom') {
      setModelMode('custom');
      return;
    }
    setModelMode('list');
    setConfig((c) => ({ ...c, model: id }));
    setVisionEnabled(false);
    setDirectorModel(config.provider, id);
  }
  function refreshFeedback() {
    setFeedback(getDirectorFeedback());
  }
  function recordHistory(kind: 'edit' | 'titles', instructionText: string, summary: string, edl?: Edl) {
    if (!project) return;
    setHistory(
      addDirectorHistory(project.id, {
        kind,
        instruction: instructionText,
        summary,
        at: Date.now(),
        ...(edl ? { edl } : {}),
      }),
    );
  }
  // Vision: the selected model entry reports its capability; cached
  // entries without the flag fall back to the local capability rule.
  const visionConfig = crew ? routes['Picture editor'] ?? config : config;
  const visionSupported = !!visionConfig.model && modelSupportsVision(visionConfig.provider, visionConfig.model);
  const visionWillSend = visionSupported && visionEnabled;
  // Show what vision would send before the user consents. The preview
  // command is optional: when it is unavailable the panel falls back
  // to the generic description below.
  useEffect(() => {
    if (!native || !visionWillSend || !project) {
      setVisionPreview('');
      return;
    }
    let cancelled = false;
    void invoke<{ supported: boolean; frames: { clipId: string; atSeconds: number }[]; note: string }>(
      'director_vision_preview',
      {
        projectId: project.id,
        revision: project.revision,
        config: visionConfig,
        scope,
        vision: {
          enabled: true,
          referenceClips: pinsOnly ? memory.references : null,
          clipId: visionScenes?.clipId ?? null,
          scenes: visionScenes?.scenes ?? [],
        },
      },
    )
      .then((found) => {
        if (!cancelled)
          setVisionPreview(
            found.note +
              (pinsOnly ? ' Pinned shots only. ' : ' ') +
              found.frames
                .map((f) => {
                  const clip = project.tracks.flatMap((t) => t.clips).find((c) => c.id === f.clipId);
                  const name = project.assets.find((a) => a.id === clip?.assetId)?.name ?? 'Clip';
                  return name + ' +' + f.atSeconds.toFixed(2) + 's';
                })
                .join(' · '),
          );
      })
      .catch(() => {
        if (!cancelled) setVisionPreview('');
      });
    return () => {
      cancelled = true;
    };
  }, [
    native,
    visionWillSend,
    project?.id,
    project?.revision,
    visionConfig.provider,
    visionConfig.model,
    visionConfig.endpoint,
    visionConfig.maxTokens,
    scopeKey,
    scopeRevision,
    visionScenes,
    pinsOnly,
    memory.references,
  ]);
  useEffect(() => {
    setConsent(false);
  }, [
    config.model,
    config.maxTokens,
    limits,
    scopeKey,
    scopeRevision,
    goal,
    style,
    mode,
    instruction,
    includeContext,
    includeGuidance,
    guidance,
    sessionGuidance,
    crew,
    routes,
    sharePreferences,
    memory,
    reports,
    evidence,
    visionWillSend,
    project?.revision,
    visionScenes,
    pinsOnly,
  ]);
  useEffect(() => {
    setReports([]);
    setScreening(false);
    setOrder(prev=>prev.filter(id=>project?.assets.some(a=>a.id===id)));
    setEvidence(null);
    setVisionScenes(null);
    setContext(null);
  }, [project?.revision]);
  const preflightTargets = [config, ...resolveCrew(config, routes, true).map(r=>r.config)];
  const preflightKey = JSON.stringify(preflightTargets);
  async function checkReadiness(targets: Config[]): Promise<ReadinessByConfig> {
    const unique = [...new Map(targets.map(c=>[readinessKey(c),c])).entries()];
    const findings = await Promise.all(unique.map(async ([key,target]) => {
      const fallback = offlineReadiness(target);
      if (fallback.configuration.state === 'blocked' || !native) return [key,fallback] as const;
      try {
        const observed = await invoke<unknown>('director_readiness',{config:target});
        if (isReadiness(observed)) return [key,observed] as const;
      } catch { /* Old native runtime or local store IPC unavailable; never assume ready. */ }
      return [key, {...fallback, configuration:{state:'unknown' as const,
        message:'Native readiness check unavailable; request will still validate setup and credential.'}}] as const;
    }));
    return Object.fromEntries(findings);
  }
  useEffect(() => {
    if (!native || !project) return;
    const version = ++readinessSequence.current;
    setCheckingReadiness(true);
    const timer = window.setTimeout(() => {
      void checkReadiness(preflightTargets).then(findings=>{
        if (version !== readinessSequence.current) return;
        setReadiness(findings);
        setCheckingReadiness(false);
      });
    },350);
    return () => {
      window.clearTimeout(timer);
      if (version === readinessSequence.current) readinessSequence.current++;
    };
  },[preflightKey,readinessEpoch,project?.id,native]);

  const impact=useMemo(()=>project && proposal && proposal.edl.baseRevision===project.revision ?
    previewDecision(project,{...proposal.edl,operations:proposal.edl.operations.filter((_,i)=>checked[i]!==false)}) : null,
    [project,proposal,checked]);
  if (!project) return null;
  let scoped: typeof project | null = null;
  let catalog: ReturnType<typeof outboundCatalog> | null = null;
  let scopeError = '';
  try {
    if (scope.kind !== 'project' && scopeRevision !== project.revision)
      throw new Error('Scope belongs to an earlier revision. Refresh the scope before sending.');
    scoped = scopedProject(project, scope);
    catalog = outboundCatalog(project, scope);
  } catch (err) { scopeError = String(err); }
  const liveModel=config.provider==='gemini'?config.model:getDirectorModel('gemini')||'gemini-3.5-flash-lite';
  const measured=reports.length && reports[0].revision===project.revision && scope.kind==='project'
    ? sequenceContext(project,reports) : undefined;
  const sceneName=scope.kind==='scene'?namedScenes.find(s=>s.startFrame===scope.startFrame&&s.endFrame===scope.endFrame)?.name:undefined;
  const contextData = scoped ? {...projectBrief(scoped, memory, evidence),sequence:measured,sceneName} :
    { notes: '', references: [], preferences: [], scan: undefined };
  const briefText = mode === 'wizard' ? `${goal}\nStyle: ${style}.\n${instruction}` : instruction;
  const priorForPreview = scope.kind === 'project' && proposalScopeKey === scopeKey
    ? (continuing?.edl ?? proposal?.edl ?? null) : null;
  const learnedForPreview = sharePreferences ? buildLearnedPreferences() : '';
  const activeRoles:AgentRole[]=crew?roleNames.slice():['Director'];
  const makeBrief=(role:AgentRole)=>roleBrief(role,briefText,
    includeContext?contextData:{notes:'',references:[],preferences:[],scan:undefined},
    guidance,sessionGuidance,includeGuidance);
  let briefError='';
  let briefPreviews:{role:AgentRole;brief:string}[]=[];
  try { briefPreviews=activeRoles.map(role=>({role,brief:makeBrief(role)})); }
  catch(error) {briefError=String(error);}
  const titleBrief = `Suggest 5 video titles and 3 opening hooks for this project. Base them only on the asset names and transcript in the context.${goal ? ` Topic: ${goal}.` : ''}${instruction ? ` Note: ${instruction}` : ''}`;
  const currentClip = project.tracks.flatMap((t) => t.clips).find((c) => c.id === selected);
  const showReview = (result: Proposal) => {
    setProposal(result);
    setProposalScopeKey(scopeKey);
    setProposalId(result.id ?? result.trace?.requestId ?? crypto.randomUUID());
    setChecked(result.edl.operations.map(() => true));
    setRoughCutApplied(false);
    setPolishUnlocked(false);
    setLearnedRecorded({ preset: false, pace: false });
    requestAnimationFrame(() => review.current?.scrollIntoView({ block: 'start' }));
  };
  const localDraft = () =>
    task(async () => {
      if (scopeError) throw new Error(scopeError);
      const edl = assemble(project, scope, order);
      setDrafts([]);
      setLog([]);
      setContinuing(null);
      showReview({ edl });
      setStatus('Local assembly ready for review. No model request was made.');
    });
  const shotPauses = evidence ? isolatedPauses(project,[evidence]) : [];
  const tighten = (all=false) =>
    task(async () => {
      if (scope.kind !== 'project') throw new Error('Pause removal ripples all tracks. Choose whole project to review this action.');
      const edl = pauseDraft(project,all?pauses:shotPauses);
      setDrafts([]);
      setLog([]);
      setContinuing(null);
      showReview({ edl });
    });

  const scanAll = () => task(async()=>{
    if(scope.kind!=='project'||!targets.length)return;
    const id='scan:'+crypto.randomUUID();
    const cancel=()=>{stop.current=true;setPhase('Stopping after current measurement');};
    const publish=(status:JobStatus,detail:string)=>publishJob({id,label:'Sequence analysis',projectId:project.id,status,detail,cancel});
    const check=()=>{
      if(stop.current)throw new Error('Sequence scan stopped. No partial results used.');
      if(useProject.getState().project!==project) throw new Error('Timeline changed. Analyse this revision again.');
    };
    setScanning(true);
    setReports([]);
    publish('running','Starting local measurements');
    try {
      const results=await scanSequence(project,targets,check,step=>{setPhase(step);publish('running',step);});
      check();
      setReports(results);
      const missing=results.reduce((n,r)=>n+r.unavailable.length,0);
      const detail=results.length+' shots checked locally · '+missing+' unavailable measurements';
      publish('succeeded',detail);
      setStatus(detail);
    }catch(e){
      publish(stop.current?'cancelled':'failed',String(e));
      throw e;
    }finally{setScanning(false);}
  });
  const scan = () =>
    task(async () => {
      if (!selected) return;
      const result = await inspectShot(project, selected, setPhase);
      if (useProject.getState().project !== project) throw new Error('Timeline changed. Analyse the clip again.');
      setEvidence(result);
      setVisionScenes(result.scenes?.length ? { clipId: result.clipId, scenes: result.scenes } : null);
      setStatus('Local analysis complete. Include project context to share measurements.');
    });
  const stale =
    proposal && (proposal.edl.projectId !== project.id || proposal.edl.baseRevision !== project.revision);
  const cloud = config.provider !== 'ollama';
  const runRoutes = resolveCrew(config, routes, crew);
  const currentReadiness = (target:Config) => readiness[readinessKey(target)] ?? offlineReadiness(target);
  const visibleMonitor = monitor ?? monitorRows(runRoutes).map(row => {
    const checks = currentReadiness(row.config);
    if (readinessBlocked(checks)) return {...row,state:'Blocked' as const,task:'Check setup',detail:readinessDetail(checks)};
    if (checkingReadiness) return {...row,state:'Waiting' as const,task:'Checking local readiness',detail:'No provider request made.'};
    if (checks.configuration.state !== 'ready' || checks.credential.state !== 'ready')
      return {...row,state:'Waiting' as const,task:'Readiness unverified',detail:readinessDetail(checks)};
    return {...row,detail:readinessDetail(checks)};
  });
  const knownBlocked = runRoutes.some(r=>readinessBlocked(currentReadiness(r.config)));
  const runCloud = runRoutes.some((r) => r.config.provider !== 'ollama');
  const editBlock = budgetError(runRoutes,limits);
  const titleBlock = budgetError([{role:'Titles',config}],limits);
  const requestCloud = (cloud && !titleBlock) || (runCloud && !editBlock);
  function loadSetup(next: RouterSetup) {
    modelRequest.current++;
    setConfig({...next.config});
    setCrew(next.crew);
    setRoutes(next.routes);
    setModels([]);
    setModelsLoading(false);
    setModelsError('');
    setModelsNote('');
    setModelMode('list');
    setCustomModel('');
    setConnectionKeyNote('');
    setSavedConnectionId('');
    setHasKey(false);
    if (key.current) key.current.value='';
    setConsent(false);
    setMonitor(null);
    setVisionEnabled(next.visionEnabled);
    setPinsOnly(next.pinsOnly);
    setVisionPreview('');
    setError('');
    setStatus('');
    setReadinessEpoch(v=>v+1);
  }
  function usePlan(rows:Row[]) {
    if (working || !rows.length || budgetError(rows,limits)) return;
    if (!priorSetup) setPriorSetup({config,routes,crew,visionEnabled,pinsOnly});
    const group = rows.length === roleNames.length;
    const proposed = group ? Object.fromEntries(rows.map(r=>[r.role,r.config])) : routes;
    loadSetup({
      config: rows[0].config,
      routes: proposed,
      crew: group,
      visionEnabled: rows[0].role !== 'Titles' && visionWillSend,
      pinsOnly,
    });
  }
  async function guardRun(rows:Row[]) {
    const problem = budgetError(rows,limits);
    if (problem) throw new Error(problem);
    if (rows.some(row=>row.config.provider!=='ollama') && !consent)
      throw new Error('Approve the current route before sending.');
    const locals=rows.filter(r=>r.config.provider==='ollama' && r.config.endpoint===localEndpoint);
    if (priorSetup && locals.length) {
      setConsent(false);
      const facts = await inspectLocal();
      for (const row of locals) {
        const model = facts.models.find(m => m.name === row.config.model);
        if (!model || !fits(facts, model))
          throw new Error('Local model unavailable or RAM has changed. Check local tools again. No generation started.');
        if (row.role !== 'Titles' && titlesOnly(model))
          throw new Error('This suggested model is for titles only. Choose an edit route before generating.');
      }
    }
    if (stop.current || useProject.getState().project !== project)
      throw new Error('Project changed before dispatch. No generation started.');
  }
  const tokenAllowance = runRoutes.reduce((sum, r) => sum + r.config.maxTokens, 0);
  function assignRole(role: CrewRole, assign: boolean) {
    try {
      const next = { ...routes };
      if (assign) {
        validateRoute(config);
        next[role] = { ...config };
      } else delete next[role];
      setRoutes(next);
      if (!priorSetup)
        setRouteWarning(writeRoutes(project!.id, next) ? '' : 'Role routes are session only: local storage unavailable.');
    } catch (e) { setRouteWarning(String(e)); }
  }
  function saveCheckpoint(next: CrewCheckpoint | null) {
    setCheckpoint(next);
    if (!writeCheckpoint(project!.id, next)) setRouteWarning('Crew checkpoint could not be saved; current draft remains reviewable.');
  }
  const summaries = proposal ? summarize(proposal.edl, project) : [];
  const operations = proposal?.edl.operations ?? [];
  const isStaged =
    operations.length > 6 &&
    operations.some((op) => ROUGH_OP_TYPES.has(op.type)) &&
    operations.some((op) => !ROUGH_OP_TYPES.has(op.type)) &&
    !operations.some((op) => ['insert', 'addTrack', 'broll', 'sfx', 'sceneCreate', 'sceneUpdate'].includes(op.type));
  const stage1Indices = operations.map((_op, i) => i).filter((i) => ROUGH_OP_TYPES.has(operations[i].type));
  const stage2Indices = operations.map((_op, i) => i).filter((i) => !ROUGH_OP_TYPES.has(operations[i].type));
  const allIndices = operations.map((_op, i) => i);
  const titleSections = titles ? parseTitleSections(titles) : [];
  const learnedSummary = buildLearnedPreferences();
  const topLearned = learnedSummary
    ? learnedSummary.slice(0, learnedSummary.indexOf('.') + 1 || learnedSummary.length)
    : '';
  const feedbackEntries = Object.entries(feedback.ops).filter(
    ([, counts]) => counts.accepted + counts.rejected + counts.modified >= 1,
  );
  const feedbackNonEmpty =
    feedbackEntries.length > 0 ||
    Object.values(feedback.presets).some((c) => c.accepted + c.rejected >= 1) ||
    Object.values(feedback.pace).some((c) => c.accepted + c.rejected >= 1);
  const task = async (action: () => Promise<void>) => {
    stop.current = false;
    setPhase('');
    setWorking(true);
    setError('');
    setStatus('');
    try {
      await action();
    } catch (e) {
      setError(String(e));
    } finally {
      setWorking(false);
    }
  };

  /** Record accept/reject feedback for one apply, plus preset/pace learning (once per proposal). */
  function recordApplyFeedback(current: Proposal, appliedOps: Operation[], rejectedOps: Operation[]) {
    recordDirectorFeedback([
      ...appliedOps.map((op) => ({ opType: op.type, outcome: 'accepted' as const })),
      ...rejectedOps.map((op) => ({ opType: op.type, outcome: 'rejected' as const })),
    ]);
    const captionApplied = appliedOps.some((op) => op.type === 'captions' || op.type === 'captionStyle');
    const captionInStage =
      appliedOps.length + rejectedOps.length > 0 &&
      [...appliedOps, ...rejectedOps].some((op) => op.type === 'captions' || op.type === 'captionStyle');
    if (current.captionPreset && !learnedRecorded.preset && (captionApplied || captionInStage)) {
      // Rejected only when every caption op in this stage was unchecked.
      recordPresetFeedback(current.captionPreset, captionApplied ? 'accepted' : 'rejected');
      setLearnedRecorded((r) => ({ ...r, preset: true }));
    }
    if (current.plan?.pace && !learnedRecorded.pace) {
      recordPaceFeedback(mapPlanPace(current.plan.pace), appliedOps.length >= 1 ? 'accepted' : 'rejected');
      setLearnedRecorded((r) => ({ ...r, pace: true }));
    }
    const update = maybeUpdateStyleDnaFromFeedback();
    if (update.changed) setLearningNote(update.note);
    refreshFeedback();
  }

  /** Apply one subset of the current proposal's ops as a sub-EDL (one undo checkpoint). */
  const applyOps = (indices: number[], stage: 'all' | 'rough' | 'polish') =>
    task(async () => {
      if (!proposal) return;
      const current = proposal;
      const checkedIndices = indices.filter((i) => checked[i] !== false);
      if (!checkedIndices.length) return;
      const subEdl: Edl = { ...current.edl, operations: checkedIndices.map((i) => current.edl.operations[i]) };
      if (!(await applyEdl(subEdl))) throw new Error(useProject.getState().error);
      const appliedOps = checkedIndices.map((i) => current.edl.operations[i]);
      const rejectedOps = indices.filter((i) => checked[i] === false).map((i) => current.edl.operations[i]);
      remember(learn(memory, current.edl.baseRevision, appliedOps, rejectedOps));
      setDrafts([]);
      setLog([]);
      saveCheckpoint(null);
      recordApplyFeedback(current, appliedOps, rejectedOps);
      if (stage === 'rough') {
        // Keep the polish ops for the next step, rebased onto the new
        // revision so the follow-up apply still validates.
        const newRevision = useProject.getState().project?.revision ?? current.edl.baseRevision + 1;
        const remainingIndices = current.edl.operations
          .map((_op, i) => i)
          .filter((i) => !ROUGH_OP_TYPES.has(current.edl.operations[i].type));
        const remainingOps = remainingIndices.map((i) => current.edl.operations[i]);
        const remainingChecked = remainingIndices.map((i) => checked[i] !== false);
        const rebased: Proposal = {
          ...current,
          edl: { ...current.edl, baseRevision: newRevision, operations: remainingOps },
        };
        setProposal(rebased);
        setChecked(remainingChecked);
        setContinuing((c) => (c ? { ...c, edl: rebased.edl } : c));
        setRoughCutApplied(true);
        setPolishUnlocked(true);
        setStatus('Rough cut applied as one undo checkpoint. Polish ops remain to review.');
        return;
      }
      setProposal(null);
      setProposalId(null);
      setContinuing(null);
      setChecked([]);
      setRoughCutApplied(false);
      setPolishUnlocked(false);
      setLearnedRecorded({ preset: false, pace: false });
      setStatus(
        stage === 'polish'
          ? 'Polish applied as one undo checkpoint.'
          : 'Approved edits applied as one undo checkpoint.',
      );
    });

  const request = () =>
    task(async () => {
      if (scopeError || briefError) throw new Error(scopeError || briefError);
      const text = briefText;
      // The conversation context: an explicit Continue, or — for a follow-up
      // with a non-empty instruction — the latest proposal.
      const prior: Continuing | null =
        continuing ??
        (proposal && proposalId ? { id: proposalId, edl: proposal.edl, summary: proposal.edl.summary } : null);
      const effectiveContinuing =
        scope.kind === 'project' && proposalScopeKey === scopeKey && instruction.trim() && prior && prior.edl.baseRevision === project.revision ? prior : null;
      if (pendingModifiedOp) {
        recordDirectorFeedback([{ opType: pendingModifiedOp, outcome: 'modified' }]);
        setPendingModifiedOp(null);
        refreshFeedback();
      }
      await guardRun(runRoutes);
      setMonitor(monitorRows(runRoutes,true).map(r=>({...r,task:'Checking local credentials before any model call'})));
      const checkedReadiness = await checkReadiness(runRoutes.map(r=>r.config));
      setReadiness(prev=>({...prev,...checkedReadiness}));
      const initialRows = monitorRows(runRoutes, true).map(row=>{
        const facts=checkedReadiness[readinessKey(row.config)];
        return readinessBlocked(facts) || (priorSetup && (facts.configuration.state !== 'ready' || facts.credential.state !== 'ready' || facts.availability.state === 'blocked'))
          ? {...row,state:'Blocked' as const,task:'Check setup',detail:readinessDetail(facts)}
          : {...row,detail:readinessDetail(facts)};
      });
      setMonitor(initialRows);
      if (initialRows.some(r => r.state === 'Blocked')) {
        setMonitor(blockWaiting(initialRows, 'Not started: another role has invalid setup.'));
        throw new Error('Check blocked role setup before running.');
      }
      if (useProject.getState().project !== project) {
        setMonitor(blockWaiting(initialRows,'Timeline changed during local readiness check.'));
        throw new Error('Timeline changed during readiness check. No model request made.');
      }
      const learned = sharePreferences ? buildLearnedPreferences() : '';
      setMessages((m) => [...m.slice(-15), { role: 'You', text }]);
      setTitles(null);
      setLog([]);
      setDrafts([]);
      setConsent(false);
      setProposal(null);
      setProposalId(null);
      const workflow = activeRoles;
      const flow=new CrewFlow(project,workflow,setFlowEvents);
      // Keep explicit routing stable throughout the run; no substitutions or retrying with another provider.
      const configs = runRoutes.map(r => r.config);
      if (crew) saveCheckpoint(null);
      let previous = effectiveContinuing;
      let result: Proposal | null = null;
      let active = -1;
      const jobId = 'director:' + flow.run.runId;
      const jobLabel = crew ? 'AI Director crew' : 'AI Director draft';
      const report = (status: JobStatus, detail: string, cancellable = false) => {
        publishJob({ id:jobId, projectId:project.id, label:jobLabel, status, detail,
          ...(cancellable ? {cancel: requestStop} : {}) });
      };
      const requestStop = () => {
        if(!flow.requestStop())return;
        stop.current = true;
        setPhase('Stopping after this request');
        report('running', 'Stop requested. Current provider request may finish; no later passes will start.');
        void invoke<StopReceipt>('crew_stop',{run:flow.run}).then(receipt=>flow.acknowledgeStop(receipt))
          .catch(()=>setRouteWarning('Native stop acknowledgement unavailable. This session will not dispatch another pass.'));
      };
      stopRun.current = requestStop;
      report('queued', scopeLabel(scope) + ' · revision ' + project.revision, true);
      try {
      for (let i = 0; i < workflow.length; i++) {
        const label = workflow[i];
        const passConfig = configs[i];
        if (stop.current || useProject.getState().project !== project)
          throw new Error('Stopped before next pass. No changes applied.');
        const brief=makeBrief(label);
        const crewTask=flow.dispatch(project,previous?.id??null);
        // Tauri Channel is bound to this one command; native drop terminates it.
        // Receipt validation remains mandatory even if the push stream is unavailable.
        let crewEvents:Channel<NativeCrewEvent>|undefined;
        try { crewEvents=new Channel(event=>flow.observeNative(event)); } catch { /* no native push callback */ }
        active = i;
        setMonitor(rows => rows && transitionMonitor(rows, i, 'Working', 'Waiting for configured model; no edits applied.'));
        setPhase(label);
        report('running', label + ' · ' + passConfig.provider + ' / ' + passConfig.model +
          ' · requesting and validating pass ' + (i + 1) + ' of ' + workflow.length, true);
        const next: Proposal = await invoke('director_propose', {
          projectId: project.id,
          revision: project.revision,
          config: passConfig,
          scope,
          instruction: brief,
          crewTask,
          crewEvents:crewEvents??null,
          consent,
          mode: 'edit',
          previousProposalId: previous?.id ?? null,
          previousEdl: previous?.edl ?? null,
          learnedPreferences: learned || null,
          vision: {
            enabled: visionWillSend && result === null && modelSupportsVision(passConfig.provider, passConfig.model),
            referenceClips: pinsOnly && result === null ? contextData.references.map(r => r.clipId) : null,
            clipId: scoped?.tracks.some(t => t.clips.some(c => c.id === visionScenes?.clipId)) ? visionScenes?.clipId : null,
            scenes: scoped?.tracks.some(t => t.clips.some(c => c.id === visionScenes?.clipId)) ? visionScenes?.scenes ?? [] : [],
          },
        });
        if (useProject.getState().project !== project)
          throw new Error('Timeline changed. No edits applied.');
        compileEdl(project, next.edl);
        if (scope.kind !== 'project') {
          if (!scoped) throw new Error('Scoped project unavailable.');
          validateScopedProposal(project,scoped,next.edl);
        }
        if (!next.edl.operations.length)
          throw new Error(label + ' returned no valid edits. Review the previous pass or revise the brief.');
        const proposalIdentity=next.id??next.trace?.requestId??'';
        flow.acknowledge(next.crewReceipt,proposalIdentity,project);
        result = next;
        previous = {
          id: proposalIdentity,
          edl: next.edl,
          summary: next.edl.summary,
        };
        setLog((rows) => [
          ...rows,
          label + ' · ' + next.edl.operations.length + ' edits · ' + (next.qaDropped?.length ?? 0) + ' dropped',
        ]);
        if (crew) {
          setDrafts((d) => [...d, { label, result: next }]);
          saveCheckpoint({ label, edl: next.edl, proposalId: previous.id, at: Date.now() });
        }
        setMonitor(rows => rows && transitionMonitor(rows, i, 'Completed',
          next.edl.operations.length + ' valid edits · ' + (next.qaDropped?.length ?? 0) + ' QA drops.'));
        active = -1;
        if (stop.current || next.crewReceipt?.stopAfterTask) {stop.current=true;throw new Error('Stopped after validating this request. No edits applied; review the saved crew draft.');}
      }
      } catch (e) {
        const reason = String(e);
        setMonitor(rows => rows && blockWaiting(
          active < 0 ? rows : transitionMonitor(rows, active, failureState(reason), reason),
          stop.current ? 'Stopped before request; no provider call made.' : 'Not started because an earlier pass did not finish.'
        ));
        flow.finish(false);
        report(stop.current ? 'cancelled' : 'failed', reason);
        stopRun.current = null;
        throw e;
      }
      stopRun.current = null;
      if (!result) {
        flow.finish(false);
        report('failed', 'No reviewable draft returned.');
        return;
      }
      flow.finish(true);
      report('succeeded', 'Validated draft · ' + result.edl.operations.length + ' edits waiting for review; nothing applied.');
      showReview(result);
      setContinuing(null);
      setMessages((m) => [...m.slice(-15), { role: 'Director', text: result.edl.summary }]);
      setStatus('Proposal validated. Nothing has changed yet.');
      recordHistory('edit', text, result.edl.summary, result.edl);
    });
  const requestTitles = () =>
    task(async () => {
      if (scopeError) throw new Error(scopeError);
      await guardRun([{role:'Titles',config}]);
      const text = titleBrief;
      setTitles(null);
      setConsent(false);
      const learned = sharePreferences ? buildLearnedPreferences() : '';
      const checks = await checkReadiness([config]);
      setReadiness(prev=>({...prev,...checks}));
      const facts=checks[readinessKey(config)];
      if (readinessBlocked(facts) || (priorSetup && (facts.configuration.state !== 'ready' || facts.credential.state !== 'ready' || facts.availability.state === 'blocked')))
        throw new Error(readinessDetail(facts));
      if (useProject.getState().project !== project) throw new Error('Timeline changed during readiness check. No model request made.');
      const titleJob = {id:'director:' + crypto.randomUUID(), projectId:project.id, label:'Director titles & hooks'};
      publishJob({...titleJob,status:'running',detail:config.provider + ' / ' + config.model + ' · requesting text'});
      let result: Proposal;
      try {
        result = await invoke<Proposal>('director_propose', {
        projectId: project.id,
        revision: project.revision,
        config,
        scope,
        instruction: text,
        consent,
        mode: 'titles',
        previousProposalId: null,
        previousEdl: null,
        learnedPreferences: learned || null,
        vision: { enabled: false, clipId: null, scenes: [] },
      });
        if (!result.text) throw new Error('Provider returned no titles.');
        if (useProject.getState().project !== project)
          throw new Error('Timeline changed during the title request; no edits applied.');
      } catch (e) {
        publishJob({...titleJob,status:'failed',detail:String(e)});
        throw e;
      }
      publishJob({...titleJob,status:'succeeded',detail:'Title suggestions ready; no timeline changes.'});
      setTitles(result.text);
      setMessages((m) => [
        ...m.slice(-15),
        { role: 'Director', text: 'Titles & hooks ready — copy what you like, nothing was applied.' },
      ]);
      setStatus('Titles & hooks ready. Nothing was applied to the timeline.');
      recordHistory('titles', text, 'Titles & hooks');
    });
  const measureLoudness = async () => {
    if (!project || !selected) return;
    setLoudness('');
    setLoudnessError('');
    try {
      const result = await invoke<LoudnessResult>('measure_loudness', {
        projectId: project.id,
        revision: project.revision,
        clipId: selected,
      });
      setLoudness(
        `Integrated ${result.integratedLufs.toFixed(1)} LUFS · suggest ${result.gainDb >= 0 ? '+' : ''}${result.gainDb.toFixed(1)} dB to reach ${result.targetLufs} LUFS (suggestion only — audio file unchanged)`,
      );
    } catch (e) {
      setLoudnessError(String(e));
    }
  };
  // Detect scenes on the selected clip so vision frames come from shot
  // boundaries instead of evenly spaced times. Uses the existing
  // scene-detection command; without it, frames are evenly spaced.
  const detectVisionScenes = async () => {
    if (!project || !selected) return;
    setVisionScenesLoading(true);
    try {
      const scenes = await invoke<Scene[]>('detect_scenes', {
        projectId: project.id,
        revision: project.revision,
        clipId: selected,
        threshold: 0.4,
      });
      setVisionScenes({ clipId: selected, scenes });
    } catch (e) {
      setError(String(e));
    } finally {
      setVisionScenesLoading(false);
    }
  };
  function continueFromHistory(entry: DirectorHistoryEntry) {
    if (!entry.edl) return;
    setContinuing({ id: `history-${entry.at}`, edl: entry.edl, summary: entry.summary });
    setMode('chat');
    setStep(2);
  }
  function continueCurrentProposal() {
    if (!proposal || !proposalId) return;
    setContinuing({ id: proposalId, edl: proposal.edl, summary: proposal.edl.summary });
    setMode('chat');
  }
  function redoOp(index: number) {
    if (!proposal || !proposalId) return;
    setInstruction(`Redo operation ${index + 1} (${summaries[index] ?? `operation ${index + 1}`}): `);
    setContinuing({ id: proposalId, edl: proposal.edl, summary: proposal.edl.summary });
    setPendingModifiedOp(proposal.edl.operations[index].type);
    setMode('chat');
    setTimeout(() => instructionRef.current?.focus(), 0);
  }
  function discardProposal() {
    saveCheckpoint(null);
    if (proposal && !stale) remember(learn(memory, project!.revision, [], proposal.edl.operations));
    setDrafts([]);
    setLog([]);
    setStatus('Draft discarded.');
    setProposal(null);
    setProposalId(null);
    setContinuing(null);
    setChecked([]);
    setPendingModifiedOp(null);
    setRoughCutApplied(false);
    setPolishUnlocked(false);
    setLearnedRecorded({ preset: false, pace: false });
    setStatus('Proposal discarded. Timeline unchanged.');
  }
  const renderOpRow = (index: number) => (
    <li key={index}>
      <label>
        <input
          type="checkbox"
          checked={checked[index] !== false}
          onChange={(e) =>
            setChecked((prev) => {
              const next = [...prev];
              while (next.length <= index) next.push(true);
              next[index] = e.target.checked;
              return next;
            })
          }
        />{' '}
        {summaries[index]}
      </label>{' '}
      <button className="button secondary" disabled={working} onClick={() => redoOp(index)}>
        Redo
      </button>
    </li>
  );
  const formatSigned = (value: number) => `${value >= 0 ? '+' : ''}${value.toFixed(2)}`;
  return (
    <section className="director-section" aria-label="AI Director">
      <div className="director-bar">
        <h2>AI Director</h2>
      </div>
      <div className="director-layout">
        <div className="director-setup">
          <ModelRouterPanel key={project.id} projectId={project.id} primary={config} saved={routes} active={runRoutes}
            readiness={readiness} checking={checkingReadiness} working={working || busy}
            frames={visionWillSend} limits={limits} usePlan={usePlan} draft={()=>void localDraft()}
            restore={priorSetup ? ()=>{loadSetup(priorSetup);setPriorSetup(null);} : null}
            changeLimits={next=>{
              setConsent(false);
              setLimits(next);
              setRouteWarning(saveLimits(project.id,next) ? '' : 'Limits apply only to this session. Project preferences could not be saved.');
            }}/>
          <div className="direction">
            <strong>Assistant editor · local</strong>
            <p>Draft a cut from the current scope or measure your footage locally.</p>
            {scoped && (scope.kind==='bin'||scope.kind==='project') && <details className="shot-order">
              <summary>Shot order · {order.length?'Custom':'Library order'}</summary>
              <p>Select in story order. Leave empty for all visual sources in this scope.</p>
              {scoped.assets.filter(a=>a.kind!=='audio').map(a=><label key={a.id}>
                <input type="checkbox" disabled={working} checked={order.includes(a.id)}
                  onChange={e=>setOrder(e.target.checked?[...order,a.id]:order.filter(id=>id!==a.id))}/>
                {order.includes(a.id)&&<b aria-hidden="true">{order.indexOf(a.id)+1}</b>}{a.name}
              </label>)}
              <button className="button secondary" onClick={()=>setOrder([])}>Reset order</button>
            </details>}
            <div className="director-actions">
              <button
                className="button secondary"
                disabled={working || busy || !project.assets.some((a) => a.kind !== 'audio')}
                onClick={() => void localDraft()}
              >
                Draft assembly
              </button>
              {native && (
                <button
                  className="button secondary"
                  disabled={!currentClip || working || busy}
                  onClick={() => void scan()}
                >
                  Analyse shot
                </button>
              )}
            </div>
            {!project.assets.length && <a href="#/media">Import footage first →</a>}
            {native && scope.kind==='project' && <div className="scan-report-controls">
              {scanning?<button className="button secondary" onClick={()=>{stop.current=true;setPhase('Stopping after current measurement');}}>Stop scan</button>:
                <button className="button secondary" disabled={working||busy||!targets.length} onClick={()=>void scanAll()}>Scan sequence ({targets.length})</button>}
              {measured && <div className="scan-report">
                <p>{reports.length} {reports.length===1?'shot':'shots'} scanned · {pauses.length} isolated pauses</p>
                {pauses.length>0 && <button className="button secondary" disabled={working||busy} onClick={()=>void tighten(true)}>Review sequence cuts ({Math.min(64,pauses.length)})</button>}
                <details><summary>Measurements by shot</summary>
                  {reports.map(r=><p key={r.clipId}>{timecode(targets.find(t=>t.id===r.clipId)?.start??0,project.settings.fps)} · {r.scenes?.length??'—'} scenes · {r.pauses?.length??'—'} pauses · {r.sound?.integratedLufs??'—'} LUFS {r.unavailable.length?'· Unavailable — '+r.unavailable.join(', '):''}</p>)}
                </details>
              </div>}
            </div>}
            {scope.kind==='project' && !!shotPauses.length && (
              <button className="button secondary" disabled={working || busy} onClick={() => void tighten()}>
                Review pause cuts ({Math.min(64, shotPauses.length)})
              </button>
            )}
            {evidence && (
              <p>
                Scene segments {evidence.scenes?.length ?? '—'} · Pauses {evidence.pauses?.length ?? '—'} ·{' '}
                {evidence.sound ? evidence.sound.integratedLufs.toFixed(1) + ' LUFS' : 'No loudness reading'}{' '}
                {evidence.unavailable.length > 0 && 'Unavailable — ' + evidence.unavailable.join(', ')}
              </p>
            )}
            <fieldset className="director-notice">
              <legend>Editing scope</legend>
              {namedScenes.length>0&&<label>Named scene
                <select value={scope.kind==='scene'&&sceneName?scope.startFrame:''} disabled={working} onChange={e=>{
                  const scene=namedScenes.find(s=>String(s.startFrame)===e.target.value);
                  chooseScope(scene?{kind:'scene',startFrame:scene.startFrame,endFrame:scene.endFrame}:wholeProject);
                }}>
                  <option value="">Whole project or custom scope</option>
                  {namedScenes.map(scene=><option key={scene.startFrame} value={scene.startFrame}>{scene.name} · {timecode(scene.startFrame,project.settings.fps)}</option>)}
                </select>
              </label>}
              <label>Context and assembly scope
                <select value={scope.kind} disabled={working} onChange={e => {
                  const kind = e.target.value;
                  if (kind === 'clip') chooseScope({kind:'clip', clipId:selected ?? ''});
                  else if (kind === 'bin') chooseScope({kind:'bin', bin:project.assets[0]?.bin ?? ''});
                  else if (kind === 'scene') chooseScope({kind:'scene', startFrame:currentClip?.start ?? 0,
                    endFrame:currentClip ? currentClip.start + currentClip.duration : 0});
                  else chooseScope(wholeProject);
                }}>
                  <option value="project">Whole project (bounded)</option>
                  <option value="clip">Selected timeline clip + linked half</option>
                  <option value="bin">Media bin</option>
                  <option value="scene">Scene frame range</option>
                </select>
              </label>
              {scope.kind === 'clip' && <>
                <p>Scoped clip: {project.tracks.flatMap(t=>t.clips).find(c=>c.id===scope.clipId)?.id || 'No clip selected'}</p>
                <button className="button secondary" disabled={!selected || working}
                  onClick={()=>chooseScope({kind:'clip',clipId:selected!})}>Use current selected clip</button>
              </>}
              {scope.kind === 'bin' && <label>Scope bin
                <select value={scope.bin} disabled={working} onChange={e=>chooseScope({kind:'bin',bin:e.target.value})}>
                  {[...new Set(project.assets.map(a=>a.bin))].sort().map(bin=><option key={bin} value={bin}>{bin || 'Unsorted'}</option>)}
                </select>
              </label>}
              {scope.kind === 'scene' && <>
                <label>Scene start frame<input type="number" min={0} value={scope.startFrame} disabled={working}
                  onChange={e=>chooseScope({...scope,startFrame:Number(e.target.value)})}/></label>
                <label>Scene end frame (exclusive)<input type="number" min={1} value={scope.endFrame} disabled={working}
                  onChange={e=>chooseScope({...scope,endFrame:Number(e.target.value)})}/></label>
                <p>Includes complete clips inside the range only, including linked halves. Split at scene boundaries to include crossing clips.</p>
              </>}
              {scope.kind !== 'project' && scopeRevision !== project.revision &&
                <button className="button secondary" disabled={working} onClick={()=>chooseScope(scope)}>Refresh scope to current revision</button>}
              {scopeError ? <p role="alert">{scopeError}</p> : <p>{scopeLabel(scope)} · {catalog?.data.assets.length ?? 0} assets ·
                {' '}{catalog?.data.tracks.reduce((count,t)=>count+t.clips.length,0) ?? 0} clips · revision {project.revision}.</p>}
              <p>Scoped assembly adds source segments as new tracks at the end of the complete timeline, never modifying other scenes.
                Prior drafts from other scopes are not reused.</p>
            </fieldset>
            <details>
              <summary>Project memory · {memory.references.length} references</summary>
              <MemorySearch key={project.id} project={project} memory={memory} working={working || busy}/>
              <p>
                Local to this project on this device. Last eight decisions inform preferences after repeated
                choices.
              </p>
              <label>
                Director notes
                <textarea
                  value={memory.notes}
                  maxLength={800}
                  onChange={(e) => remember({ ...memory, notes: e.target.value })}
                  placeholder="Continuity, look, characters, shots to protect…"
                />
              </label>
              <button
                className="button secondary"
                disabled={!selected || memory.references.length >= 6 || memory.references.includes(selected)}
                onClick={() => selected && remember({ ...memory, references: [...memory.references, selected] })}
              >
                Pin selected clip
              </button>
              {memory.references.map((id) => {
                const c = project.tracks.flatMap((t) => t.clips).find((c) => c.id === id);
                return (
                  <p key={id}>
                    {c
                      ? project.assets.find((a) => a.id === c.assetId)?.name + ' · frame ' + c.start
                      : 'Removed shot'}{' '}
                    <button
                      className="button secondary"
                      onClick={() =>
                        remember({ ...memory, references: memory.references.filter((r) => r !== id) })
                      }
                    >
                      Unpin
                    </button>
                  </p>
                );
              })}
              <p>
                {memory.decisions.length} decisions ·{' '}
                {contextData.preferences.map(([type, weight]) => weight + ' ' + type).join(', ')}
              </p>
              <button
                className="button secondary"
                onClick={() => {
                  remember({ notes: '', references: [], decisions: [] });
                  setEvidence(null);
                  setVisionScenes(null);
                  setIncludeContext(false);
                }}
              >
                Clear project memory
              </button>
              <DirectionFile key={project.revision} project={project} memory={memory} guidance={guidance} working={working}
                restore={d=>{remember(d.memory);changeGuidance(d.guidance);setIncludeContext(false);setIncludeGuidance(false);setConsent(false);setPinsOnly(false);setVisionEnabled(false);}}/>
            </details>
            {!persisted && <p role="alert">Storage unavailable. Changes are session only.</p>}
            <label className="consent">
              <input
                type="checkbox"
                checked={includeContext}
                onChange={(e) => setIncludeContext(e.target.checked)}
              />
              Include notes, shot references, project preferences and analysis
            </label>
            {includeContext && (
              <details>
                <summary>Review extra context</summary>
                <pre>{JSON.stringify(contextData, null, 2)}</pre>
              </details>
            )}
            <label className="consent">
              <input
                type="checkbox"
                checked={crew}
                disabled={working}
                onChange={(e) => setCrew(e.target.checked)}
              />
              Three passes (specialist crew)
            </label>
            {crew && (
              <details open>
                <summary>Specialist routing · explicit provider choices</summary>
                <p>Picture → sound and color → continuity. Choose a model under Setup, then assign it to a role.
                  Unassigned roles use the current model. No automatic provider substitution. Only the picture pass may receive frames.</p>
                {roleNames.map(role => {
                  const assigned = routes[role];
                  const target = assigned ?? config;
                  const manifest = capabilities(target);
                  return <div key={role} className="director-notice">
                    <strong>{role}</strong><p>{target.provider} · {target.model || 'No model selected'} · {manifest.location}
                      {' · '}{manifest.acceptsFrames ? 'Frame-capable adapter' : 'Metadata-only adapter (vision not supported by this integration)'}
                      {' · '}{target.maxTokens} output tokens</p>
                    {assigned && <button type="button" className="button secondary" disabled={working}
                      onClick={()=>{
                        setConfig({...target});setModelMode('custom');setCustomModel(target.model);
                        setVisionEnabled(false);setHasKey(false);
                        if(key.current) key.current.value='';
                        setStatus('Loaded role model into Setup. Unassigned roles use the current Setup model; assigned routes are unchanged.');
                      }}>Load {role} into Setup</button>}
                    <button className="button secondary" disabled={working || !config.model}
                      onClick={() => assignRole(role, true)}>Assign current model to {role}</button>
                    {assigned && <button className="button secondary" disabled={working}
                      onClick={() => assignRole(role, false)}>Use default for {role}</button>}
                  </div>;
                })}
                <p>Maximum output token allowances combined: {tokenAllowance.toLocaleString()}.
                  Input, reasoning and provider pricing can add cost. This is not a monetary cap.</p>
              </details>
            )}
            <details>
              <summary>Built-in and custom agent guidance</summary>
              <p>Built-in roles and native safety/consent rules stay active. Your current editing goal overrides session, role and project editorial preferences. Project guidance stays on this device until explicitly included in a model request.</p>
              <label>Project crew guidance<textarea value={guidance.project} maxLength={600} disabled={working}
                onChange={e=>changeGuidance({...guidance,project:e.target.value})}/></label>
              <label>Session crew guidance<textarea value={sessionGuidance} maxLength={600} disabled={working}
                onChange={e=>setSessionGuidance(e.target.value)}/></label>
              {activeRoles.map(role=><div key={role} className="director-notice">
                <strong>{role}</strong><p>{builtInRoleInstructions[role]}</p>
                <label>Custom guidance for {role}<textarea maxLength={600} disabled={working}
                  value={guidance.roles[role]??''} onChange={e=>changeGuidance({...guidance,roles:{...guidance.roles,[role]:e.target.value}})}/></label>
              </div>)}
              <label className="consent"><input type="checkbox" checked={includeGuidance} disabled={working}
                onChange={e=>setIncludeGuidance(e.target.checked)}/> Include custom crew guidance in the approved request</label>
              {guidanceWarning&&<p role="alert">{guidanceWarning}</p>}
            </details>
            <section aria-label="Crew Monitor" className="director-notice">
              <h4>Crew Monitor</h4>
              <p>Local preflight only: no model calls, no media, and no credentials exposed. Ready means setup and credential are present, not verified account or model access.</p>
              <button className="button secondary" disabled={working || checkingReadiness || !native}
                onClick={()=>{setMonitor(null);setReadinessEpoch(n=>n+1);}}>{checkingReadiness ? 'Checking local readiness…' : 'Re-check model readiness'}</button>
              {visibleMonitor.map(row => {
                const facts=currentReadiness(row.config);
                return <div key={row.role} data-testid={'crew-' + row.role} aria-live="polite">
                  <strong>{row.role}</strong> · <span>{row.state}</span>
                  <p>{row.config.provider} / {row.config.model || 'No model selected'} · {row.task}</p>
                  <p>{row.detail}</p>
                  <dl data-testid={'readiness-' + row.role}>
                    <dt>Configuration</dt><dd>{facts.configuration.state} · {facts.configuration.message}</dd>
                    <dt>Credential</dt><dd>{facts.credential.state} · {facts.credential.message}</dd>
                    <dt>Provider / model availability</dt><dd>{facts.availability.state} · {facts.availability.message}</dd>
                    <dt>Footage vision</dt><dd>{facts.acceptsFrames ? 'Adapter permits sampled frames (model not live-verified)' : 'Metadata only: this adapter/model does not support frames'}</dd>
                  </dl>
                  {(row.startedAt || row.endedAt) && <small>
                    {row.startedAt && 'Started ' + new Date(row.startedAt).toLocaleTimeString()}
                    {row.endedAt && ' · Ended ' + new Date(row.endedAt).toLocaleTimeString()}
                  </small>}
                </div>;
              })}
              {flowEvents.length>0&&<details>
                <summary>Agent message flow · {flowEvents.length} observed events</summary>
                <p>Observed native Tauri Channel messages, request/response acknowledgements and dependency handoffs, not remote socket or provider progress. Replay is read-only and never sends a model request.</p>
                <ol aria-label="Agent event journal">{flowEvents.map(event=><li key={event.sequence}>
                  {event.sequence} · {event.kind}{event.role?' · '+event.role:''}
                  {event.taskId?' · task '+event.taskId.slice(0,8):''}
                  {event.dependency?' · after '+event.dependency.slice(0,8):''}
                </li>)}</ol>
              </details>}
              {monitor && !working && monitor.some(r => r.state === 'Blocked' || r.state === 'Failed') &&
                <p>Review the completed draft if available. Change a blocked role in Setup or adjust its route, then
                  approve the next run again. Nothing retries automatically.</p>}
              {monitor && !working && <button className="button secondary" onClick={() => setMonitor(null)}>
                Show current setup
              </button>}
            </section>
            {routeWarning && <p role="alert">{routeWarning}</p>}
            {checkpoint && checkpoint.edl.baseRevision === project.revision && (
              <div className="director-notice">
                <p>Saved crew checkpoint: {checkpoint.label} · Completed draft, not applied · revision {checkpoint.edl.baseRevision} · {new Date(checkpoint.at).toLocaleString()}.</p>
                <button className="button secondary" disabled={working}
                  onClick={() => void task(async () => {
                    const recovered = readCheckpoint(project);
                    if (!recovered) throw new Error('Saved draft no longer matches this revision.');
                    showReview({ edl: recovered.edl, id: recovered.proposalId });
                    setStatus('Recovered validated draft; no model request made.');
                  })}>Review saved crew draft</button>
                <button className="button secondary" disabled={working} onClick={() => saveCheckpoint(null)}>Forget saved crew draft</button>
              </div>
            )}
            {working && (
              <p role="status">
                {phase || 'Working'}…{' '}
                {crew && passes.some((p) => p[0] === phase) && (
                  <button
                    className="button secondary"
                    onClick={() => stopRun.current?.()}
                  >
                    Stop after request
                  </button>
                )}
              </p>
            )}
            {status && !working && <p>{status}</p>}
            {log.map((line) => (
              <p key={line}>{line}</p>
            ))}
            {drafts.map((d) => (
              <button
                className="button secondary"
                key={d.label}
                disabled={working}
                onClick={() => {
                  setContinuing(null);
                  showReview(d.result);
                }}
              >
                Review {d.label}
              </button>
            ))}
            {error && (
              <p role="alert" className="error">
                {error}
              </p>
            )}
          </div>
          <div className="director-tabs" role="tablist" aria-label="Director mode">
            <button role="tab" aria-selected={mode === 'wizard'} onClick={() => setMode('wizard')}>
              Director Wizard
            </button>
            <button role="tab" aria-selected={mode === 'chat'} onClick={() => setMode('chat')}>
              Chat-to-Edit
            </button>
          </div>
          {!native && (
            <p className="director-notice">
              Desktop required for credentials and model requests. This browser can validate and review an EDL
              locally; no API keys are accepted here.
            </p>
          )}
          <details open={step === 1}>
            <summary>1. Choose your model & credential storage</summary>
            <fieldset disabled={working}>
              <label>
                Provider
                <select value={config.provider} onChange={(e) => changeProvider(e.target.value as Provider)}>
                  {providers.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Model
                <select
                  value={modelMode === 'custom' ? '__custom' : config.model}
                  onChange={(e) => pickModel(e.target.value)}
                >
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.recommended ? `★ ${m.id}` : m.id}
                    </option>
                  ))}
                  {!config.model && (
                    <option value="" disabled>
                      Choose a model
                    </option>
                  )}
                  {config.provider === 'openai' && !models.some((m) => m.id === 'gpt-6.3-astra') && (
                    <option value="gpt-6.3-astra">GPT-6.3 Astra</option>
                  )}
                  {config.model &&
                    !models.some((m) => m.id === config.model) &&
                    config.model !== 'gpt-6.3-astra' && <option value={config.model}>{config.model}</option>}
                  <option value="__custom">Custom model…</option>
                </select>
              </label>
              {modelMode === 'custom' && (
                <label>
                  Custom model id
                  <input
                    value={customModel}
                    onChange={(e) => {
                      setCustomModel(e.target.value);
                      setConfig((c) => ({ ...c, model: e.target.value }));
                      setVisionEnabled(false);
                      setDirectorModel(config.provider, e.target.value);
                    }}
                    maxLength={200}
                    placeholder="Exact model ID from your provider"
                    spellCheck={false}
                  />
                </label>
              )}
              <button
                className="button secondary"
                disabled={
                  !native ||
                  modelsLoading ||
                  (cloud && !hasKey && !['claude', 'bedrock', 'vertex'].includes(config.provider))
                }
                onClick={() =>
                  void refreshModels(
                    config.provider,
                    key.current?.value ?? '',
                    config.endpoint,
                    true,
                    config.model,
                  )
                }
              >
                {modelsLoading ? 'Loading models…' : 'Refresh models'}
              </button>
              {modelsNote && <p>{modelsNote}</p>}
              {modelsError && (
                <p role="alert" className="error">
                  {modelsError}
                </p>
              )}
              {config.provider === 'compatible' && (
                <>
                  <label>
                    Saved connection
                    <select
                      value={savedConnectionId}
                      disabled={!native}
                      onChange={(e) => pickSavedConnection(e.target.value)}
                    >
                      <option value="">Choose a saved connection…</option>
                      {savedConnections.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name} — {c.baseUrl}
                        </option>
                      ))}
                    </select>
                  </label>
                  {connectionKeyNote && <p>{connectionKeyNote}</p>}
                </>
              )}
              {visionConfig.model && visionSupported && (
                <>
                  <label className="consent">
                    <input
                      type="checkbox"
                      checked={visionEnabled}
                      disabled={!native}
                      onChange={(e) => setVisionEnabled(e.target.checked)}
                    />
                    Include video frames — let the Director see the footage (up to 6 frames).
                  </label>
                  <p>
                    {visionPreview ||
                      'Frames are taken at scene boundaries when available, otherwise evenly spaced across the project. Each frame is at most 500 KB. Frames go only to the first-pass provider: ' + visionConfig.provider + ' / ' + visionConfig.model + '.'}
                  </p>
                  {visionWillSend && (
                    <label className="consent">
                      <input
                        type="checkbox"
                        checked={pinsOnly}
                        disabled={working}
                        onChange={(e) => setPinsOnly(e.target.checked)}
                      />
                      Only pinned shots · one middle frame each. Missing pins send no substitute frames.
                    </label>
                  )}
                  {visionWillSend && !pinsOnly && (
                    <div className="director-actions">
                      <button
                        className="button secondary"
                        disabled={!native || working || visionScenesLoading || !selected}
                        onClick={() => void detectVisionScenes()}
                      >
                        {visionScenesLoading ? 'Detecting scenes…' : 'Detect scenes for vision frames'}
                      </button>
                      {visionScenes && (
                        <>
                          <span>
                            {visionScenes.scenes.length} scene{visionScenes.scenes.length === 1 ? '' : 's'} on the
                            selected clip.
                          </span>
                          <button className="button secondary" onClick={() => setVisionScenes(null)}>
                            Clear scenes
                          </button>
                        </>
                      )}
                      {!selected && <span>Select a clip on the timeline to use its scene boundaries.</span>}
                    </div>
                  )}
                </>
              )}
              {visionConfig.model && !visionSupported && (
                <p>
                  This model does not support vision, so the proposal uses project metadata only — no video frames
                  are sent.
                </p>
              )}
              {['compatible', 'ollama', 'bedrock', 'vertex'].includes(config.provider) && (
                <label>
                  Full API endpoint
                  <input
                    value={config.endpoint}
                    onChange={(e) => {
                      setConfig({ ...config, endpoint: e.target.value });
                      setSavedConnectionId('');
                    }}
                    placeholder={
                      config.provider === 'compatible'
                        ? 'https://your-host/v1/chat/completions'
                        : 'Full model request URL'
                    }
                  />
                </label>
              )}
              {config.provider === 'bedrock' && (
                <p>Uses a Bedrock API key (bearer token), not an AWS access-key/secret pair.</p>
              )}
              {config.provider === 'vertex' && (
                <p>
                  Uses a Google OAuth access token. Tokens expire; replace yours when needed. Use the Google
                  publisher generateContent endpoint.
                </p>
              )}
              {cloud && (
                <>
                  <label>
                    Credential storage
                    <select
                      value={storage}
                      disabled={!native}
                      onChange={(e) => setStorage(e.target.value as 'os' | 'session')}
                    >
                      <option value="os">OS credential store (recommended)</option>
                      <option value="session">Session only — cleared on app exit</option>
                    </select>
                  </label>
                  <label>
                    API key / access token
                    <input
                      ref={key}
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      disabled={!native}
                      maxLength={8192}
                      onChange={(e) => setHasKey(!!e.target.value)}
                      placeholder={
                        native ? 'Stored only by Rust, never in project data' : 'Available in the desktop app'
                      }
                    />
                  </label>
                  <div className="director-actions">
                    <button
                      className="button secondary"
                      disabled={!native || !config.model}
                      onClick={() =>
                        void task(async () => {
                          const secret = key.current?.value;
                          if (key.current) key.current.value = '';
                          if (!secret) throw new Error('Enter a credential.');
                          try { await invoke('director_credential', { config, key: secret, storage }); }
                          finally { setConsent(false); setReadinessEpoch(n=>n+1); }
                          setStatus(
                            storage === 'os'
                              ? 'Saved in the OS credential store.'
                              : 'Stored in Rust memory for this session only. Existing OS credentials are unchanged.',
                          );
                        })
                      }
                    >
                      Save credential
                    </button>
                    <button
                      className="button secondary"
                      disabled={!native || !config.model}
                      onClick={() =>
                        void task(async () => {
                          try { await invoke('director_credential', { config, key: null, storage: null }); }
                          finally { setConsent(false); setReadinessEpoch(n=>n+1); }
                          setStatus(
                            'Saved OS/session credential removed. Environment credentials, if configured, are unchanged.',
                          );
                        })
                      }
                    >
                      Forget credential
                    </button>
                  </div>
                  <p>
                    No silent fallback: if the OS store is unavailable, explicitly choose Session only and enter
                    the key again.
                  </p>
                </>
              )}
              <label>
                Maximum output tokens
                <input
                  type="number"
                  min={256}
                  max={8192}
                  value={config.maxTokens}
                  onChange={(e) => setConfig({ ...config, maxTokens: Number(e.target.value) })}
                />
              </label>
              <p>
                One request at a time. No automatic retry or provider fallback. Pricing varies by
                model; the token cap is not a dollar-budget guarantee.
              </p>
            </fieldset>
            <button className="button secondary" onClick={() => setStep(2)}>
              Continue to edit brief
            </button>
          </details>
          {limits.calls > 0 && native && liveModel && scope.kind==='project' && (
            <LiveBrief
              key={JSON.stringify([liveModel, project.revision, includeContext && contextData])}
              config={{provider:'gemini',model:liveModel,endpoint:'',maxTokens:4096}}
              context={includeContext ? JSON.stringify(contextData) : 'No extra context'}
              useBrief={(text) => {
                setInstruction(text);
                setMode('chat');
                setConsent(false);
              }}
            />
          )}
          <div className="director-brief">
            <h3>2. {mode === 'wizard' ? 'Shape your edit' : 'Tell the Director what to change'}</h3>
            {continuing && (
              <p className="director-notice">
                Continuing: {continuing.summary}{' '}
                <button className="button secondary" onClick={() => setContinuing(null)}>
                  Clear
                </button>
              </p>
            )}
            {mode === 'wizard' && (
              <>
                <label>
                  Editing goal
                  <input
                    value={goal}
                    onChange={(e) => setGoal(e.target.value)}
                    maxLength={1000}
                    placeholder="Turn this interview into a concise opening"
                  />
                </label>
                <label>
                  Editorial direction
                  <select value={style} onChange={(e) => setStyle(e.target.value)}>
                    <option>Preserve original pacing</option>
                    <option>Tighter cuts with natural pauses</option>
                    <option>Documentary with B-roll</option>
                    <option>Short-form with kinetic captions</option>
                  </select>
                </label>
              </>
            )}
            <label>
              {mode === 'wizard' ? 'Constraints and details' : 'Edit request'}
              <textarea
                ref={instructionRef}
                value={instruction}
                onChange={(e) => setInstruction(e.target.value)}
                maxLength={3000}
                rows={4}
                placeholder={
                  continuing
                    ? 'Revise: e.g. make it faster, use fewer captions…'
                    : 'Keep the opening sentence. Duck music under dialogue. Do not change locked tracks.'
                }
              />
            </label>
            <p>
              Up to 100 assets, 200 clips and 8,000 transcript characters. Paths and media bytes are excluded.
              Existing caption timings are the transcript; this does not transcribe media. Each request uses
              current project context, not earlier chat messages.
            </p>
            <button
              className="button secondary"
              disabled={!native || working || !!scopeError}
              onClick={() =>
                void task(async () => {
                  setContext(
                    await invoke('director_context', { projectId: project.id, revision: project.revision, scope }),
                  );
                })
              }
            >
              Inspect outbound context
            </button>
            {context && (
              <details>
                <summary>
                  {context.bytes.toLocaleString()} bytes · {context.omittedAssets} assets / {context.omittedClips}{' '}
                  clips omitted
                </summary>
                <pre>{JSON.stringify(context.data, null, 2)}</pre>
              </details>
            )}
            <label className="consent">
              <input type="checkbox" checked={sharePreferences} disabled={working}
                onChange={e => setSharePreferences(e.target.checked)} />
              Include global learned editing preferences
            </label>
            <details>
              <summary>Review outbound catalog, brief, model recipients and limits</summary>
              <pre>{JSON.stringify(runRoutes.map(r => ({
                role: r.role, provider: r.config.provider, model: r.config.model,
                location: capabilities(r.config).location, outputTokens: r.config.maxTokens,
                endpoint: r.config.endpoint || 'Provider default',
              })), null, 2)}</pre>
              {catalog && <details><summary>Catalog and transcript · {catalog.bytes.toLocaleString()} bytes ·
                {' '}{catalog.omittedAssets} assets / {catalog.omittedClips} clips excluded</summary>
                <pre>{JSON.stringify(catalog.data,null,2)}</pre></details>}
              <details><summary>Exact first-pass brief and optional data</summary>
                {briefError&&<p role="alert">{briefError}</p>}
                <pre>{JSON.stringify({brief:briefPreviews[0]?.brief??null, roleBriefs:briefPreviews,
                  scopeConstraint: scope.kind !== 'project' ? 'Use only assets and clips provided in this scoped catalog or freshly created Scene3D assets. Never ripple globally. Preserve clips outside scope and refuse scene updates affecting an excluded reference.' : null,
                  learnedPreferences:learnedForPreview || null,
                  previousDraft: instruction.trim() && priorForPreview?.baseRevision === project.revision ? priorForPreview : null,
                  vision:visionWillSend ? (visionPreview || 'Up to six in-scope frames, extraction may omit failed frames.') : 'No frames',
                  titlesAction:{provider:config.provider,model:config.model,brief:titleBrief},
                },null,2)}</pre>
              </details>
              <p>Every pass receives the scoped catalog and role brief. Later specialists receive the newly generated
                preceding EDL (not available to preview yet). Titles use the selected setup model and no frames.
                Project paths and unselected footage are not sent. Notes are user-entered; inspect them before sharing.</p>
            </details>
            {editBlock && <p role="alert" className="director-notice">{editBlock} Check Model router.</p>}
            {titleBlock && titleBlock!==editBlock && <p className="director-notice">Titles unavailable. {titleBlock}</p>}
            {requestCloud && (
              <label className="consent">
                <input
                  type="checkbox"
                  checked={consent}
                  disabled={!native || working || !!scopeError}
                  onChange={(e) => setConsent(e.target.checked)}
                />
                I approve sending this brief, enabled project context, opted-in custom guidance, learned preferences, previous draft and
                bounded catalog/transcript for {scopeLabel(scope)} (revision {project.revision})
                {visionWillSend ? ' and up to 6 video frames from the footage' : ''} to{' '}
                {Array.from(new Set([...runRoutes.map(r => r.config.provider), config.provider])).map(id => providers.find(p => p[0] === id)?.[1]).join(', ')}.
              </label>
            )}
            <button
              className="button primary"
              disabled={
                !native ||
                working ||
                busy ||
                !!scopeError ||
                !!briefError ||
                checkingReadiness ||
                knownBlocked ||
                !!editBlock ||
                !config.model ||
                (runCloud && !consent) ||
                !(instruction.trim() || goal.trim())
              }
              onClick={() => void request()}
            >
              {working
                ? 'Waiting for a validated proposal…'
                : crew
                  ? 'Run three passes'
                  : 'Generate edit proposal'}
            </button>
            <button
              className="button secondary"
              disabled={!native || working || busy || !!scopeError || checkingReadiness || readinessBlocked(currentReadiness(config)) || !!titleBlock || !config.model || (cloud && !consent)}
              onClick={() => void requestTitles()}
            >
              {working ? 'Working…' : 'Suggest titles & hooks'}
            </button>
            <button
              className="button secondary"
              disabled={!native || working || !selected}
              onClick={() => void measureLoudness()}
            >
              Measure loudness
            </button>
            {!selected && <p>Select a clip on the timeline to measure its loudness.</p>}
            {loudness && <p role="status">{loudness}</p>}
            {loudnessError && (
              <p role="alert" className="error">
                {loudnessError}
              </p>
            )}
            {titles && (
              <div className="titles-result">
                <h4>Titles & hooks</h4>
                {titleSections.length > 0 ? (
                  <>
                    {titleSections.map((s) => (
                      <div key={s.title}>
                        <h5>{s.title}</h5>
                        <pre>{s.body}</pre>
                        <button
                          className="button secondary"
                          onClick={() => {
                            void navigator.clipboard.writeText(s.body);
                            setCopiedSection(s.title);
                            setTimeout(() => setCopiedSection(null), 2000);
                          }}
                        >
                          {copiedSection === s.title ? 'Copied ✓' : `Copy ${s.title}`}
                        </button>
                      </div>
                    ))}
                    <button
                      className="button secondary"
                      onClick={() => {
                        void navigator.clipboard.writeText(titles);
                        setCopied(true);
                        setTimeout(() => setCopied(false), 2000);
                      }}
                    >
                      {copied ? 'Copied ✓' : 'Copy all'}
                    </button>
                  </>
                ) : (
                  <>
                    <pre>{titles}</pre>
                    <button
                      className="button secondary"
                      onClick={() => {
                        void navigator.clipboard.writeText(titles);
                        setCopied(true);
                        setTimeout(() => setCopied(false), 2000);
                      }}
                    >
                      {copied ? 'Copied ✓' : 'Copy all'}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
          {history.length > 0 && (
            <div className="director-history">
              <h4>Recent Director requests</h4>
              <ol>
                {history
                  .slice()
                  .reverse()
                  .map((h, i) => (
                    <li key={`${h.at}-${i}`}>
                      <span>
                        {h.kind === 'titles' ? 'Titles' : 'Edit'} · {new Date(h.at).toLocaleString()}
                      </span>
                      <p>{h.summary}</p>
                      <button
                        className="button secondary"
                        onClick={() => {
                          setInstruction(h.instruction);
                          setMode('chat');
                          setStep(2);
                        }}
                      >
                        Reuse
                      </button>
                      {h.edl && (
                        <button className="button secondary" onClick={() => continueFromHistory(h)}>
                          Continue this proposal
                        </button>
                      )}
                    </li>
                  ))}
              </ol>
            </div>
          )}
          {feedbackNonEmpty && (
            <div className="director-learned">
              <h4>What the Director learned</h4>
              <ul>
                {feedbackEntries.map(([opType, counts]) => {
                  const total = counts.accepted + counts.rejected + counts.modified;
                  return (
                    <li key={opType}>
                      {directorOpLabel(opType)}: {counts.accepted}/{total} accepted
                    </li>
                  );
                })}
              </ul>
              {topLearned && <p>{topLearned}</p>}
              {learningNote && <p role="status">{learningNote}</p>}
              <button
                className="button secondary"
                onClick={() => {
                  resetDirectorFeedback();
                  setFeedback(getDirectorFeedback());
                  setLearningNote('');
                }}
              >
                Reset learning
              </button>
            </div>
          )}
          <details className="edl-import">
            <summary>Review a typed EDL JSON proposal</summary>
            <label>
              EDL JSON
              <textarea
                rows={7}
                value={raw}
                onChange={(e) => setRaw(e.target.value)}
                maxLength={262144}
                spellCheck={false}
              />
            </label>
            <button
              className="button secondary"
              disabled={working || busy}
              onClick={() => {
                setError('');
                try {
                  const edl = parseEdl(raw);
                  compileEdl(project, edl);
                  const id = `imported-${edl.baseRevision}-${Date.now()}`;
                  setProposal({ edl });
                  setProposalId(id);
                  setChecked(edl.operations.map(() => true));
                  setRoughCutApplied(false);
                  setPolishUnlocked(false);
                  setLearnedRecorded({ preset: false, pace: false });
                  setStatus('Local EDL validated. Nothing has changed yet.');
                } catch (e) {
                  setError(String(e));
                }
              }}
            >
              Validate proposal
            </button>
          </details>
        </div>
        <aside ref={review} className="director-review" aria-label="Chat and edit approval">
          <h3>3. Review & approve</h3>
          <p className="director-badge">Propose → validate → approve → one undo</p>
          <div className="director-messages" aria-live="polite">
            {messages.map((m, i) => (
              <div key={i}>
                <strong>{m.role}</strong>
                <p>{m.text}</p>
              </div>
            ))}
          </div>
          {proposal ? (
            <>
              <h4>{proposal.edl.summary}</h4>
              <p>
                {proposal.edl.operations.length} operations · based on revision {proposal.edl.baseRevision}
              </p>
              {proposal.visionNote && <p>{proposal.visionNote}</p>}
              {proposal.plan ? (
                <p>
                  {(['pace', 'cuts', 'captions', 'grade', 'music'] as const).map((field) => (
                    <span
                      key={field}
                      style={{
                        display: 'inline-block',
                        border: '1px solid var(--color-border-strong)',
                        borderRadius: 4,
                        padding: '2px 6px',
                        marginRight: 6,
                        marginBottom: 4,
                      }}
                    >
                      {field.charAt(0).toUpperCase() + field.slice(1)}: {proposal.plan![field]}
                    </span>
                  ))}
                </p>
              ) : (
                <p>Plan not returned by this model.</p>
              )}
              {proposal.qaDropped && proposal.qaDropped.length > 0 && (
                <p>
                  QA dropped {proposal.qaDropped.length} op(s):{' '}
                  {proposal.qaDropped.map((q) => `#${q.index + 1}: ${q.reason}`).join('; ')} (deterministic Rust
                  validation — these operations were removed before review.)
                </p>
              )}
              {proposal.diff && (
                <p>
                  vs previous: +{proposal.diff.added} added, −{proposal.diff.removed} removed, ~
                  {proposal.diff.changed} changed
                </p>
              )}
              {proposal.gradeSuggestion && (
                <p>
                  <span
                    style={{
                      display: 'inline-block',
                      border: '1px solid var(--color-border-strong)',
                      borderRadius: 4,
                      padding: '2px 6px',
                      marginRight: 6,
                    }}
                  >
                    Grade suggestion: brightness {formatSigned(proposal.gradeSuggestion.brightness)} · contrast{' '}
                    {formatSigned(proposal.gradeSuggestion.contrast)} · saturation{' '}
                    {formatSigned(proposal.gradeSuggestion.saturation)}
                    {proposal.gradeSuggestion.cube ? ` · cube: ${proposal.gradeSuggestion.cube}` : ''}
                  </span>
                </p>
              )}
              {proposal.captionPreset && (
                <p>
                  <span
                    style={{
                      display: 'inline-block',
                      border: '1px solid var(--color-border-strong)',
                      borderRadius: 4,
                      padding: '2px 6px',
                      marginRight: 6,
                    }}
                  >
                    Caption preset: {proposal.captionPreset}
                  </span>
                </p>
              )}
              {impact && <div className="draft-impact">
                {impact.error && <p role="alert" className="error">{impact.error}</p>}
                {impact.draft && <>
                  <p>Selected edit · {timecode(impact.result.end,project.settings.fps)} · {impact.result.count} active clips · {impact.result.issues.length} coverage gaps</p>
                  {impact.result.limit && <p role="alert">{impact.result.limit}</p>}
                  <button className="button secondary" disabled={working||busy||!impact.result.end} onClick={()=>setScreening(true)}>Preview selected edits</button>
                  {screening && <Screening project={impact.draft} close={()=>setScreening(false)}/>}
                </>}
              </div>}
              {isStaged ? (
                <>
                  <h5>Stage 1 — Rough cut</h5>
                  <ol>{stage1Indices.map(renderOpRow)}</ol>
                  <div className="director-actions">
                    <button
                      className="button primary"
                      disabled={
                        !!stale ||
                        busy ||
                        working ||
                        !stage1Indices.length ||
                        !stage1Indices.some((i) => checked[i] !== false)
                      }
                      onClick={() => void applyOps(stage1Indices, 'rough')}
                    >
                      Apply rough cut
                    </button>
                  </div>
                  <h5>Stage 2 — Polish</h5>
                  <ol>{stage2Indices.map(renderOpRow)}</ol>
                  <div className="director-actions">
                    {roughCutApplied || polishUnlocked ? (
                      <button
                        className="button primary"
                        disabled={
                          !!stale ||
                          busy ||
                          working ||
                          !stage2Indices.length ||
                          !stage2Indices.some((i) => checked[i] !== false)
                        }
                        onClick={() => void applyOps(stage2Indices, 'polish')}
                      >
                        Apply polish
                      </button>
                    ) : (
                      <button
                        className="button secondary"
                        disabled={working}
                        onClick={() => setPolishUnlocked(true)}
                      >
                        Skip to polish
                      </button>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <ol>{allIndices.map(renderOpRow)}</ol>
                  <div className="director-actions">
                    <button
                      className="button primary"
                      disabled={
                        !!stale || !impact?.draft || busy || working || !proposal.edl.operations.length || !checked.some((c) => c)
                      }
                      onClick={() => void applyOps(allIndices, 'all')}
                    >
                      Approve & apply edits
                    </button>
                  </div>
                </>
              )}
              {stale && (
                <p role="alert" className="error">
                  Stale proposal: the project changed. Generate a new proposal.
                </p>
              )}
              <div className="director-actions">
                <button className="button secondary" disabled={working} onClick={() => continueCurrentProposal()}>
                  Continue
                </button>
                <button className="button secondary" disabled={working} onClick={() => discardProposal()}>
                  Discard proposal
                </button>
              </div>
              <details>
                <summary>Validated EDL and request trace</summary>
                <pre>{JSON.stringify(proposal, null, 2)}</pre>
                <p>
                  Trace is session-only. Provider usage is shown when reported. Cost is not estimated. No shell or
                  external tools were invoked.
                </p>
              </details>
            </>
          ) : (
            <div className="director-empty">
              <strong>You are the final decision.</strong>
              <p>
                Generated edits appear here before anything touches your timeline. Invalid output is rejected,
                never silently repaired.
              </p>
            </div>
          )}
          <div role="status" aria-live="polite">
            {working ? 'Working… No edits are applied while a request is running.' : status}
          </div>
          {error && <p className="error">{error}</p>}
        </aside>
      </div>
    </section>
  );
}
