import { useState } from 'react';
import type { Project } from './project';
import type { Memory } from './studioAgent';
import { validateGuidance, type Guidance } from './crewFlow';
import { useProject } from './store';
import { operationTypes } from './edl';

type Direction = { memory: Memory; guidance: Guidance };
const limit = 32768;
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const exact = (v: unknown, keys: string[]) =>
  object(v) && Object.keys(v).sort().join('|') === keys.sort().join('|');
const decisions = (v: unknown) =>
  Array.isArray(v) && v.length <= operationTypes.length && v.every((k) => operationTypes.includes(k));

export function readDirection(raw: string, p: Project): Direction {
  if (new TextEncoder().encode(raw).length > limit) throw new Error('Direction file exceeds 32 KB.');
  const v = JSON.parse(raw);
  if (
    !exact(v, ['version', 'projectId', 'revision', 'memory', 'guidance']) ||
    v.version !== 1 ||
    v.projectId !== p.id ||
    v.revision !== p.revision
  )
    throw new Error('Open the matching project and revision first.');
  const m = v.memory,
    g = v.guidance;
  const clips = new Set(p.tracks.flatMap((t) => t.clips.map((c) => c.id)));
  if (
    !exact(m, ['notes', 'references', 'decisions']) ||
    typeof m.notes !== 'string' ||
    m.notes.length > 800 ||
    !Array.isArray(m.references) ||
    m.references.length > 6 ||
    m.references.some((id: unknown) => typeof id !== 'string' || !clips.has(id)) ||
    !Array.isArray(m.decisions) ||
    m.decisions.length > 8 ||
    m.decisions.some(
      (d: Memory['decisions'][number]) =>
        !exact(d, ['revision', 'accepted', 'declined']) ||
        !Number.isSafeInteger(d.revision) ||
        d.revision < 0 ||
        d.revision > p.revision ||
        !decisions(d.accepted) ||
        !decisions(d.declined),
    )
  )
    throw new Error('Invalid decisions or missing reference clips. Unpin removed shots before export.');
  if (!exact(g, ['project', 'roles']) || !object(g.roles)) throw new Error('Invalid crew guidance.');
  validateGuidance(g.project);
  for (const role of Object.keys(g.roles)) {
    if (!['Director', 'Picture editor', 'Sound & color', 'Continuity editor'].includes(role))
      throw new Error('Unknown crew role.');
    validateGuidance(g.roles[role]);
  }
  return { memory: m, guidance: g };
}

export function DirectionFile({
  project,
  memory,
  guidance,
  restore,
  working,
}: Direction & {
  project: Project;
  restore: (d: Direction) => void;
  working: boolean;
}) {
  const [error, setError] = useState('');
  const [candidate, setCandidate] = useState<Direction | null>(null);
  function download() {
    try {
      const raw = JSON.stringify(
        { version: 1, projectId: project.id, revision: project.revision, memory, guidance },
        null,
        2,
      );
      readDirection(raw, project);
      const anchor = document.createElement('a');
      anchor.href = URL.createObjectURL(new Blob([raw], { type: 'application/json' }));
      anchor.download = 'StudioCut-direction-r' + project.revision + '.json';
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(anchor.href), 30000);
      setError('');
    } catch (e) {
      setError(String(e));
    }
  }
  async function preview(file: File) {
    setCandidate(null);
    try {
      if (file.size > limit) throw new Error('Direction file exceeds 32 KB.');
      const value = readDirection(await file.text(), project);
      if (useProject.getState().project !== project) throw new Error('Project changed.');
      setCandidate(value);
      setError('');
    } catch (e) {
      setError(String(e));
    }
  }
  return (
    <fieldset disabled={working}>
      <legend>Portable direction · revision {project.revision}</legend>
      <p>
        Keep this separate JSON file with the saved project. It includes notes, pinned clip IDs, decisions and
        role guidance. Review private text before sharing.
      </p>
      <button className="button secondary" onClick={download}>
        Export direction
      </button>
      <label>
        Load direction
        <input
          type="file"
          accept=".json"
          onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = '';
            if (file) void preview(file);
          }}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      {candidate && (
        <>
          <pre>{JSON.stringify(candidate, null, 2)}</pre>
          <button
            className="button secondary"
            onClick={() => {
              restore(candidate);
              setCandidate(null);
            }}
          >
            Replace local direction
          </button>
          <button className="button secondary" onClick={() => setCandidate(null)}>
            Cancel import
          </button>
        </>
      )}
    </fieldset>
  );
}
