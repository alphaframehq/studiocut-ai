import { invoke } from '@tauri-apps/api/core';
import { useRef, useState } from 'react';
import { getWhisperBinary, getWhisperModel } from './preferences';
import { studioHref } from './routes';
import { native } from './store';
import {
  fits,
  localEndpoint,
  recommend,
  titlesOnly,
  usage,
  type Inventory,
  type Limits,
  type Options,
  type Row,
  type Task,
} from './modelRouter';
import './router.css';

export async function inspectLocal() {
  const inv = await invoke<Inventory>('director_resources', { endpoint: localEndpoint });
  if (!Array.isArray(inv?.models))
    throw new Error('Local inventory unavailable. Update or restart the desktop app.');
  return inv;
}

type Props = Omit<Options, 'task' | 'inventory'> & {
  projectId: string;
  working: boolean;
  checking: boolean;
  active: Row[];
  changeLimits: (limits: Limits) => void;
  usePlan: (rows: Row[]) => void;
  draft: () => void;
  restore: (() => void) | null;
};

export function ModelRouterPanel(props: Props) {
  const { projectId, working, checking, limits, changeLimits, restore } = props;
  const [task, setTask] = useState<Task>('director');
  const [inventory, setInventory] = useState<Inventory | null>(null);
  const [whisper, setWhisper] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [failure, setFailure] = useState('');
  const pending = useRef(0);
  async function inspect() {
    const id = ++pending.current;
    setScanning(true);
    setFailure('');
    setInventory(null);
    try {
      const [facts, speech] = await Promise.all([
        inspectLocal(),
        getWhisperModel()
          ? invoke<string>('transcription_status', {
              binary: getWhisperBinary(),
              model: getWhisperModel(),
            }).catch(() => null)
          : null,
      ]);
      if (id !== pending.current) return;
      setInventory(facts);
      setWhisper(speech === 'Local transcription ready');
    } catch (err) {
      if (id === pending.current) setFailure(String(err));
    } finally {
      if (id === pending.current) setScanning(false);
    }
  }
  const plan = recommend({ ...props, task, inventory });
  const planned = usage(plan.rows);
  const current = usage(props.active);
  const models = inventory?.models.filter((m) => fits(inventory, m));
  const summary =
    limits.calls === 0
      ? 'Local only'
      : current.calls
        ? current.calls + ' API ' + (current.calls === 1 ? 'pass' : 'passes')
        : 'Local model';
  return (
    <details className="model-router">
      <summary>
        Model router <span>{summary}</span>
      </summary>
      <fieldset disabled={working}>
        <label>
          Editing task
          <select value={task} onChange={(e) => setTask(e.target.value as Task)}>
            <option value="director">Direct a cut</option>
            <option value="crew">Picture, sound and continuity</option>
            <option value="titles">Titles and hooks</option>
            <option value="assembly">Assemble footage locally</option>
            <option value="dialogue">Transcribe dialogue</option>
          </select>
        </label>
        <div className="router-limits">
          <label>
            API calls per run
            <select
              value={limits.calls}
              onChange={(e) => changeLimits({ ...limits, calls: Number(e.target.value) })}
            >
              <option value="0">Local only</option>
              {[1, 2, 3].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <label>
            API output tokens
            <select
              disabled={!limits.calls}
              value={limits.tokens}
              onChange={(e) => changeLimits({ ...limits, tokens: Number(e.target.value) })}
            >
              {[512, 1024, 2048, 4096, 8192, 12288, 24576].map((n) => (
                <option key={n} value={n}>
                  {n.toLocaleString()}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p>
          Limits apply to each Director edit or titles run. Input and reasoning may cost extra. Live and
          transcription have separate approvals.
        </p>
        <button
          type="button"
          className="button secondary"
          disabled={scanning || !native}
          onClick={() => void inspect()}
        >
          {scanning ? 'Checking local tools…' : 'Check local tools'}
        </button>
        {inventory && (
          <button className="button secondary" type="button" onClick={() => setInventory(null)}>
            Clear scan results
          </button>
        )}
        {!inventory && !failure && (
          <p>
            Optional check of available RAM, Ollama on port 11434 and configured Whisper. No downloads or
            media sent.
          </p>
        )}
        {failure && <p role="alert">{failure}</p>}
        {inventory && (
          <div className="router-facts">
            <strong>
              {inventory.availableMib === null
                ? 'RAM unknown'
                : (inventory.availableMib / 1024).toFixed(1) + ' GiB available'}
            </strong>
            <p>Whisper · {whisper ? 'local setup found' : 'not configured or unavailable'}</p>
            <p>
              Ollama ·{' '}
              {inventory.error ||
                (models?.length ? models.length + ' estimated to fit' : 'no local model fits')}
            </p>
            <p>
              RAM estimates reserve 2 GiB plus twice the model file size. GPU memory is unverified.
              Use a trusted local-only server.
            </p>
            {models?.some(titlesOnly) && (
              <p>Models below 1B parameters are suggested for titles only.</p>
            )}
          </div>
        )}
        <div className="router-plan" aria-live="polite">
          <strong>Suggested route</strong>
          {plan.rows.map(({ role, config }) => (
            <div className="router-pass" key={role}>
              <b>{role}</b>
              <span>
                {config.provider} · {config.model} · {config.maxTokens.toLocaleString()} tokens
              </span>
            </div>
          ))}
          {plan.rows.length > 0 && (
            <p>
              {planned.calls} API {planned.calls === 1 ? 'call' : 'calls'} · {planned.tokens.toLocaleString()}{' '}
              API output tokens max
            </p>
          )}
          <p>{plan.reason}</p>
          {task === 'dialogue' ? (
            <>
              <p>
                {inventory && whisper
                  ? 'Use local Whisper in Analysis.'
                  : 'Pick local Whisper or an approved transcription API in Analysis.'}
              </p>
              {!working && <a href={studioHref(projectId, 'edit', 'analysis')}>Open dialogue analysis →</a>}
            </>
          ) : task === 'assembly' ? (
            <button className="button secondary" type="button" onClick={props.draft}>
              Review local assembly
            </button>
          ) : (
            <button
              className="button secondary"
              type="button"
              disabled={!native || !plan.rows.length || checking || scanning}
              onClick={() => props.usePlan(plan.rows)}
            >
              Use suggested route
            </button>
          )}
        </div>
        {restore && (
          <>
            <p>
              Session setup loaded. Check the brief and recipients before each run. To share frames, opt in
              again.
            </p>
            <button type="button" className="button secondary" onClick={restore}>
              Restore previous setup
            </button>
          </>
        )}
      </fieldset>
    </details>
  );
}
