import { useShallow } from 'zustand/react/shallow';
import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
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

import { Screening } from './Preview';
import { Crew, resolveCrew, type Assignment, type Config, type Provider } from './Crew';
import {
  scanSequence,
  scanTargets,
  isolatedPauses,
  pauseDraft,
  sequenceContext,
  previewDecision,
  timecode,
} from './sequence';
import { Sparkles, ListChecks, Clapperboard, Settings2, MessagesSquare } from 'lucide-react';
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
/** Local mirror of the backend vision-capability rule (OpenAI and
 * Gemini vision-capable models only). Used when a cached model entry
 * carries no vision flag yet. Unknown capability means no frames. */
function modelSupportsVision(provider: Provider, model: string): boolean {
  const id = model.trim().toLowerCase();
  if (provider === 'openai')
    return (
      id === 'gpt-6.3-astra' ||
      ['gpt-4o', 'gpt-4.1', 'gpt-4-turbo', 'gpt-5', 'chatgpt-4o'].some((p) => id.startsWith(p))
    );
  if (provider === 'gemini') return id.startsWith('gemini-') && !id.includes('embedding');
  return false;
}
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
const ROUGH_OP_TYPES = new Set<Operation['type']>([
  'trim',
  'split',
  'delete',
  'ripple',
  'move',
  'jCut',
  'lCut',
]);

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

export function DirectorPanel() {
  const { project, busy, applyEdl, selected } = useProject(
    useShallow(({ project, busy, applyEdl, selected }) => ({ project, busy, applyEdl, selected })),
  );
  const [memory, setMemory] = useState(() => readMemory(project?.id ?? ''));
  const [persisted, setPersisted] = useState(true);
  const [includeContext, setIncludeContext] = useState(false);
  const [crew, setCrew] = useState(false);
  const [screening, setScreening] = useState(false);
  const [assignments, setAssignments] = useState<Assignment[]>([null, null, null]);
  const [reports, setReports] = useState<Evidence[]>([]);
  const [scanning, setScanning] = useState(false);
  const [bin, setBin] = useState<string | null>(null);
  const [selection, setSelection] = useState<string[]>([]);
  const targets = useMemo(() => (project ? scanTargets(project) : []), [project]);
  const safeCuts = useMemo(() => (project ? isolatedPauses(project, reports) : []), [project, reports]);
  const [evidence, setEvidence] = useState<Evidence | null>(null);
  const [phase, setPhase] = useState('');
  const [log, setLog] = useState<string[]>([]);
  const [drafts, setDrafts] = useState<{ label: string; result: Proposal }[]>([]);
  const stop = useRef(false);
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
  useEffect(() => {
    setSelection((prev) =>
      prev.filter((id) => project?.assets.some((a) => a.id === id && (bin === null || a.bin === bin))),
    );
    if (bin !== null && !project?.assets.some((a) => a.bin === bin)) setBin(null);
  }, [project?.assets, bin]);
  const liveModel =
    config.provider === 'gemini' ? config.model : getDirectorModel('gemini') || 'gemini-3.5-flash-lite';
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
      const found = await invoke<{ models: VisionListedModel[]; note: string | null }>(
        'list_director_models',
        {
          request: { provider: p, apiKey: keyValue, endpoint: endpointValue },
        },
      );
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
      getDirectorModel(p) ||
      (p === 'openai' ? 'gpt-6.3-astra' : p === 'gemini' ? 'gemini-3.5-flash-lite' : '');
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
  const selectedModel = models.find((m) => m.id === config.model);
  const visionSupported =
    !!config.model && (selectedModel?.vision ?? modelSupportsVision(config.provider, config.model));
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
        config,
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
    config.provider,
    config.model,
    visionScenes,
    pinsOnly,
    memory.references,
  ]);
  useEffect(() => {
    setConsent(false);
  }, [
    config.model,
    assignments,
    reports,
    instruction,
    goal,
    style,
    mode,
    continuing,
    proposalId,
    includeContext,
    crew,
    memory,
    evidence,
    visionWillSend,
    project?.revision,
    visionScenes,
    pinsOnly,
  ]);
  useEffect(() => {
    setEvidence(null);
    setReports([]);
    setVisionScenes(null);
    setContext(null);
    setScreening(false);
  }, [project?.revision]);
  const impact = useMemo(() => {
    if (!project || !proposal || proposal.edl.baseRevision !== project.revision) return null;
    return previewDecision(project, {
      ...proposal.edl,
      operations: proposal.edl.operations.filter((_, i) => checked[i] !== false),
    });
  }, [project, proposal, checked]);
  const contextData = useMemo(
    () =>
      project
        ? { ...projectBrief(project, memory, evidence), sequence: sequenceContext(project, reports) }
        : null,
    [project, memory, evidence, reports],
  );
  if (!project || !contextData) return null;
  const bins = [...new Set(project.assets.filter((a) => a.kind !== 'audio').map((a) => a.bin))];
  const visualAssets = project.assets.filter((a) => a.kind !== 'audio' && (bin === null || a.bin === bin));
  const workflow = crew ? resolveCrew(config, assignments) : [{ label: 'Director', role: '', config }];
  const destinations = [
    ...new Set(workflow.map((p) => providers.find((v) => v[0] === p.config.provider)?.[1])),
  ].join(', ');
  const needsConsent = workflow.some((p) => p.config.provider !== 'ollama');
  const ready = workflow.every((p) => p.config.model.trim());
  const go = (selector: string) => {
    const panel = review.current?.closest('.director-layout')?.querySelector<HTMLElement>(selector);
    if (panel instanceof HTMLDetailsElement) panel.open = true;
    panel?.scrollIntoView({ block: 'start' });
  };
  const currentClip = project.tracks.flatMap((t) => t.clips).find((c) => c.id === selected);
  const showReview = (result: Proposal) => {
    setProposal(result);
    setProposalId(result.id ?? result.trace?.requestId ?? crypto.randomUUID());
    setChecked(result.edl.operations.map(() => true));
    setRoughCutApplied(false);
    setPolishUnlocked(false);
    setLearnedRecorded({ preset: false, pace: false });
    requestAnimationFrame(() => review.current?.scrollIntoView({ block: 'start' }));
  };
  const localDraft = () =>
    task(async () => {
      const edl = assemble(project, selection.length ? selection : visualAssets.map((a) => a.id));
      setDrafts([]);
      setLog([]);
      setContinuing(null);
      showReview({ edl });
      setStatus('Local assembly ready for review. No model request was made.');
    });
  const tighten = (sequence = false) =>
    task(async () => {
      const cuts = sequence ? safeCuts : evidence?.revision === project.revision ? evidence.pauses : [];
      const edl = pauseDraft(project, cuts ?? []);
      setDrafts([]);
      setLog([]);
      setContinuing(null);
      showReview({ edl });
    });
  const scanAll = () =>
    task(async () => {
      const check = () => {
        if (stop.current || useProject.getState().project !== project)
          throw new Error('Scan stopped or revision changed. No edits made.');
      };
      setScanning(true);
      setReports([]);
      setEvidence(null);
      setVisionScenes(null);
      try {
        const results = await scanSequence(project, targets, check, setPhase);
        setReports(results);
        setStatus('Scan complete. Review the measurements and proposed pauses.');
      } finally {
        setScanning(false);
      }
    });
  const scan = () =>
    task(async () => {
      if (!selected) return;
      const result = await inspectShot(project, selected, setPhase);
      if (useProject.getState().project !== project)
        throw new Error('Timeline changed. Analyse the clip again.');
      setEvidence(result);
      setVisionScenes(result.scenes?.length ? { clipId: result.clipId, scenes: result.scenes } : null);
      setStatus('Local analysis complete. Include project context to share measurements.');
    });
  const stale =
    proposal && (proposal.edl.projectId !== project.id || proposal.edl.baseRevision !== project.revision);
  const cloud = config.provider !== 'ollama';
  const summaries = proposal ? summarize(proposal.edl, project) : [];
  const operations = proposal?.edl.operations ?? [];
  const isStaged =
    operations.length > 6 &&
    operations.some((op) => ROUGH_OP_TYPES.has(op.type)) &&
    operations.some((op) => !ROUGH_OP_TYPES.has(op.type)) &&
    !operations.some((op) => ['insert', 'addTrack', 'broll', 'sfx'].includes(op.type));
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
      const subEdl: Edl = {
        ...current.edl,
        operations: checkedIndices.map((i) => current.edl.operations[i]),
      };
      if (!(await applyEdl(subEdl))) throw new Error(useProject.getState().error);
      const appliedOps = checkedIndices.map((i) => current.edl.operations[i]);
      const rejectedOps = indices.filter((i) => checked[i] === false).map((i) => current.edl.operations[i]);
      remember(learn(memory, current.edl.baseRevision, appliedOps, rejectedOps));
      setDrafts([]);
      setLog([]);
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
      const text = mode === 'wizard' ? `${goal}\nStyle: ${style}.\n${instruction}` : instruction;
      // The conversation context: an explicit Continue, or — for a follow-up
      // with a non-empty instruction — the latest proposal.
      const prior: Continuing | null =
        continuing ??
        (proposal && proposalId
          ? { id: proposalId, edl: proposal.edl, summary: proposal.edl.summary }
          : null);
      const effectiveContinuing =
        instruction.trim() && prior && prior.edl.baseRevision === project.revision ? prior : null;
      if (pendingModifiedOp) {
        recordDirectorFeedback([{ opType: pendingModifiedOp, outcome: 'modified' }]);
        setPendingModifiedOp(null);
        refreshFeedback();
      }
      if (!ready) throw new Error('Choose a model for every role.');
      if (needsConsent && !consent) throw new Error('Confirm provider access before sending.');
      const learned = buildLearnedPreferences();
      setMessages((m) => [...m.slice(-15), { role: 'You', text }]);
      setTitles(null);
      setLog([]);
      setDrafts([]);
      setConsent(false);
      setProposal(null);
      setProposalId(null);
      let previous = effectiveContinuing;
      let result: Proposal | null = null;
      for (const { label, role, config: assigned } of workflow) {
        if (stop.current || useProject.getState().project !== project)
          throw new Error('Stopped before next pass. No changes applied.');
        const brief =
          role || includeContext
            ? roleBrief(
                role ? label + ' — ' + role : '',
                text,
                includeContext
                  ? contextData
                  : { notes: '', references: [], preferences: [], scan: undefined },
              )
            : text;
        setPhase(label);
        const next: Proposal = await invoke('director_propose', {
          projectId: project.id,
          revision: project.revision,
          config: assigned,
          instruction: brief,
          consent,
          mode: 'edit',
          previousProposalId: previous?.id ?? null,
          previousEdl: previous?.edl ?? null,
          learnedPreferences: learned || null,
          vision: {
            enabled: visionWillSend && result === null,
            referenceClips: pinsOnly && result === null ? memory.references : null,
            clipId: visionScenes?.clipId ?? null,
            scenes: visionScenes?.scenes ?? [],
          },
        });
        if (stop.current || useProject.getState().project !== project)
          throw new Error('Stopped or timeline changed. No edits applied.');
        compileEdl(project, next.edl);
        if (!next.edl.operations.length)
          throw new Error(label + ' returned no valid edits. Review the previous pass or revise the brief.');
        result = next;
        previous = {
          id: next.id ?? next.trace?.requestId ?? crypto.randomUUID(),
          edl: next.edl,
          summary: next.edl.summary,
        };
        setLog((rows) => [
          ...rows,
          label +
            ' · ' +
            assigned.model +
            ' · ' +
            next.edl.operations.length +
            ' edits · ' +
            (next.qaDropped?.length ?? 0) +
            ' dropped',
        ]);
        if (crew) setDrafts((d) => [...d, { label, result: next }]);
      }
      if (!result) return;
      showReview(result);
      setContinuing(null);
      setMessages((m) => [...m.slice(-15), { role: 'Director', text: result.edl.summary }]);
      setStatus('Proposal validated. Nothing has changed yet.');
      recordHistory('edit', text, result.edl.summary, result.edl);
    });
  const requestTitles = () =>
    task(async () => {
      const text = `Suggest 5 video titles and 3 opening hooks for this project. Base them only on the asset names and transcript in the context.${goal ? ` Topic: ${goal}.` : ''}${instruction ? ` Note: ${instruction}` : ''}`;
      setTitles(null);
      setConsent(false);
      const learned = buildLearnedPreferences();
      const result = await invoke<Proposal>('director_propose', {
        projectId: project.id,
        revision: project.revision,
        config,
        instruction: text,
        consent,
        mode: 'titles',
        previousProposalId: null,
        previousEdl: null,
        learnedPreferences: learned || null,
        vision: { enabled: false, clipId: null, scenes: [] },
      });
      if (!result.text) throw new Error('Provider returned no titles.');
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
        <div className="panel-title">
          <Sparkles size={17} />
          <h2>AI Director</h2>
          <span>{working ? phase : proposal ? 'Review draft' : 'Revision ' + project.revision}</span>
        </div>
        <div className="director-jump" aria-label="Director shortcuts">
          <button onClick={() => go('.direction')}>
            <Clapperboard size={14} />
            Cut
          </button>
          <button onClick={() => go('.director-setup > details.model-settings')}>
            <Settings2 size={14} />
            Model
          </button>
          <button onClick={() => go('.director-brief')}>
            <MessagesSquare size={14} />
            Brief
          </button>
          {native && liveModel && <button onClick={() => go('.live-brief')}>Live</button>}
          <button aria-label="Review proposal" onClick={() => go('.director-review')}>
            <ListChecks size={14} />
            Review
          </button>
        </div>
        {working && (
          <div role="status" className="run-state">
            {phase || 'Working'}…
            {(scanning || (crew && passes.some((p) => p[0] === phase))) && (
              <button
                className="button secondary"
                onClick={() => {
                  stop.current = true;
                  setPhase('Stopping after this request');
                }}
              >
                Stop after request
              </button>
            )}
          </div>
        )}
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
      </div>
      <div className="director-layout">
        <div className="director-setup">
          <div className="direction">
            <strong>Local assembly</strong>
            <p>
              Append {selection.length || visualAssets.length} shots with linked sound. Review before
              applying.
            </p>
            {project.assets.filter((a) => a.kind !== 'audio').length > 1 && (
              <details>
                <summary>Shot order · {selection.length ? 'Custom' : 'Library order'}</summary>
                <label>
                  Source bin
                  <select
                    value={bin === null ? '*' : 'bin:' + bin}
                    onChange={(e) => {
                      setBin(e.target.value === '*' ? null : e.target.value.slice(4));
                      setSelection([]);
                    }}
                  >
                    <option value="*">All visual media</option>
                    {bins.map((b) => (
                      <option key={b} value={'bin:' + b}>
                        {b || 'Unsorted'}
                      </option>
                    ))}
                  </select>
                </label>
                <p>Select in story order. Leave empty to include the full bin.</p>
                {visualAssets.map((a) => (
                  <label key={a.id} className="consent">
                    <input
                      type="checkbox"
                      checked={selection.includes(a.id)}
                      onChange={(e) =>
                        setSelection(
                          e.target.checked ? [...selection, a.id] : selection.filter((id) => id !== a.id),
                        )
                      }
                    />
                    {selection.includes(a.id) ? selection.indexOf(a.id) + 1 + ' · ' : ''}
                    {a.name}
                  </label>
                ))}
                <button className="button secondary" onClick={() => setSelection([])}>
                  Reset order
                </button>
              </details>
            )}
            <div className="director-actions">
              <button
                className="button primary"
                disabled={working || busy || !visualAssets.length}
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
            {native && (
              <button
                className="button secondary"
                disabled={busy || working || !targets.length}
                onClick={() => void scanAll()}
              >
                Scan sequence ({targets.length})
              </button>
            )}
            {reports.length > 0 && (
              <div className="scan-report">
                <strong>
                  {reports.length} shots scanned · {safeCuts.length} isolated pauses
                </strong>
                <p>
                  Counts use enabled 1× footage. Overlaps, locked edits and entire takes are protected. Ripple
                  cuts shift later material on all tracks.
                </p>
                <details>
                  <summary>Measurements by shot</summary>
                  {reports.map((r) => {
                    const c = targets.find((t) => t.id === r.clipId);
                    return (
                      c && (
                        <button
                          key={c.id}
                          className="button secondary"
                          onClick={() => {
                            useProject.getState().seek(c.start);
                            useProject.setState({ selected: c.id });
                            setEvidence(r);
                            setVisionScenes(r.scenes?.length ? { clipId: r.clipId, scenes: r.scenes } : null);
                          }}
                        >
                          {timecode(c.start, project.settings.fps)} · {r.scenes?.length ?? '—'} scenes ·{' '}
                          {r.pauses?.length ?? '—'} pauses ·{' '}
                          {r.sound ? r.sound.integratedLufs.toFixed(1) + ' LUFS' : '—'}{' '}
                          {r.unavailable.length ? ' · Missing ' + r.unavailable.join(', ') : ''}
                        </button>
                      )
                    );
                  })}
                </details>
                {!!safeCuts.length && (
                  <button
                    className="button primary"
                    disabled={busy || working}
                    onClick={() => void tighten(true)}
                  >
                    Review sequence cuts ({Math.min(64, safeCuts.length)})
                  </button>
                )}
              </div>
            )}
            {!project.assets.length && <a href="#/media">Import footage first →</a>}
            {!!evidence?.pauses?.length && (
              <button className="button secondary" disabled={working || busy} onClick={() => void tighten()}>
                Review pause cuts ({Math.min(64, evidence.pauses.length)})
              </button>
            )}
            {evidence && (
              <p>
                Scene segments {evidence.scenes?.length ?? '—'} · Pauses {evidence.pauses?.length ?? '—'} ·{' '}
                {evidence.sound ? evidence.sound.integratedLufs.toFixed(1) + ' LUFS' : 'No loudness reading'}{' '}
                {evidence.unavailable.length > 0 && 'Unavailable — ' + evidence.unavailable.join(', ')}
              </p>
            )}
            <details>
              <summary>Project memory · {memory.references.length} references</summary>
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
                onClick={() =>
                  selected && remember({ ...memory, references: [...memory.references, selected] })
                }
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
                  setReports([]);
                  setVisionScenes(null);
                  setIncludeContext(false);
                }}
              >
                Clear project memory
              </button>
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
              Three passes · assign a model per role
            </label>
            {crew && (
              <Crew
                base={config}
                assignments={assignments}
                setAssignments={setAssignments}
                disabled={working}
                phase={working ? phase : ''}
                completed={drafts.map((d) => d.label)}
              />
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
          <details className="model-settings" open={step === 1}>
            <summary>Model setup · {config.model || config.provider}</summary>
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
              {config.model && visionSupported && (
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
                      'Frames are taken at scene boundaries when available, otherwise evenly spaced across the project. Each frame is at most 500 KB. Frames are sent only to this provider, using your configured key.'}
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
                            {visionScenes.scenes.length} scene{visionScenes.scenes.length === 1 ? '' : 's'} on
                            the selected clip.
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
              {config.model && !visionSupported && (
                <p>
                  This model does not support vision, so the proposal uses project metadata only — no video
                  frames are sent.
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
                          await invoke('director_credential', { config, key: secret, storage });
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
                          await invoke('director_credential', { config, key: null, storage: null });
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
                    No silent fallback: if the OS store is unavailable, explicitly choose Session only and
                    enter the key again.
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
                No automatic provider fallback. One request at a time; one rate-limit retry. Pricing varies by
                model; the token cap is not a dollar-budget guarantee.
              </p>
            </fieldset>
            <button
              className="button secondary"
              onClick={() => {
                setStep(2);
                requestAnimationFrame(() => go('.director-brief'));
              }}
            >
              Continue to edit brief
            </button>
          </details>
          {native && liveModel && (
            <LiveBrief
              key={JSON.stringify([liveModel, project.revision, includeContext && contextData])}
              config={{ provider: 'gemini', model: liveModel, endpoint: '', maxTokens: 4096 }}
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
              disabled={!native || working}
              onClick={() =>
                void task(async () => {
                  setContext(
                    await invoke('director_context', { projectId: project.id, revision: project.revision }),
                  );
                })
              }
            >
              Inspect outbound context
            </button>
            {context && (
              <details>
                <summary>
                  {context.bytes.toLocaleString()} bytes · {context.omittedAssets} assets /{' '}
                  {context.omittedClips} clips omitted
                </summary>
                <pre>{JSON.stringify(context.data, null, 2)}</pre>
              </details>
            )}
            {needsConsent && (
              <label className="consent">
                <input
                  type="checkbox"
                  checked={consent}
                  disabled={!native || working}
                  onChange={(e) => setConsent(e.target.checked)}
                />
                I approve sending this brief, enabled project context, learned preferences, previous draft and
                bounded catalog/transcript context to {destinations} ({workflow.length} edit{' '}
                {crew ? 'requests' : 'request'}).
                {visionWillSend ? ' Up to six frames go only to the main model.' : ''}
              </label>
            )}
            <button
              className="button primary"
              disabled={
                !native ||
                working ||
                busy ||
                !ready ||
                (needsConsent && !consent) ||
                !(instruction.trim() || (mode === 'wizard' && goal.trim()))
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
              disabled={!native || working || busy || !config.model || (cloud && !consent)}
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
              {impact?.result && (
                <div className="impact">
                  <strong>After selected edits</strong>
                  <p>
                    {timecode(impact.result.end, project.settings.fps)} · {impact.result.picture} video ·{' '}
                    {impact.result.sound} audio · {impact.result.issues.length} coverage gaps
                  </p>
                  {!!impact.result.end && (
                    <button
                      className="button secondary"
                      disabled={busy || working}
                      onClick={() => setScreening(true)}
                    >
                      Preview selected edits
                    </button>
                  )}
                  {screening && <Screening project={impact.draft} close={() => setScreening(false)} />}
                  {impact.result.limit && <p>{impact.result.limit}</p>}
                </div>
              )}
              {impact?.error && <p role="alert">Check selected edits together. {impact.error}</p>}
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
              ) : null}
              {proposal.qaDropped && proposal.qaDropped.length > 0 && (
                <p>
                  QA dropped {proposal.qaDropped.length} op(s):{' '}
                  {proposal.qaDropped.map((q) => `#${q.index + 1}: ${q.reason}`).join('; ')} (deterministic
                  Rust validation — these operations were removed before review.)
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
                    Grade suggestion: brightness {formatSigned(proposal.gradeSuggestion.brightness)} ·
                    contrast {formatSigned(proposal.gradeSuggestion.contrast)} · saturation{' '}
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
                        !!stale ||
                        !!impact?.error ||
                        busy ||
                        working ||
                        !proposal.edl.operations.length ||
                        !checked.some((c) => c)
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
                <button
                  className="button secondary"
                  disabled={working}
                  onClick={() => continueCurrentProposal()}
                >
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
                  Trace is session-only. Provider usage is shown when reported. Cost is not estimated. No
                  shell or external tools were invoked.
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
