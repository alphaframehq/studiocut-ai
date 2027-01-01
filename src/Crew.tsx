import { passes } from './studioAgent';
import { getDirectorModel } from './preferences';

export type Provider =
  'gemini' | 'openai' | 'claude' | 'groq' | 'openrouter' | 'compatible' | 'ollama' | 'bedrock' | 'vertex';
export type Config = { provider: Provider; model: string; endpoint: string; maxTokens: number };
type Specialist = 'gemini' | 'openai' | 'ollama';
export type Assignment = { provider: Specialist; model: string } | null;

export function resolveCrew(base: Config, assignments: Assignment[]) {
  return passes.map(([label, role], i) => {
    const override = assignments[i];
    const config = !override
      ? base
      : {
          ...base,
          ...override,
          model: override.model.trim(),
          endpoint: override.provider === 'ollama' ? 'http://127.0.0.1:11434/api/chat' : '',
        };
    return { label, role, config };
  });
}
export function Crew({
  assignments,
  setAssignments,
  base,
  disabled,
  phase,
  completed,
}: {
  assignments: Assignment[];
  setAssignments: (next: Assignment[]) => void;
  base: Config;
  disabled: boolean;
  phase: string;
  completed: string[];
}) {
  function change(i: number, value: Assignment) {
    setAssignments(assignments.map((a, index) => (i === index ? value : a)));
  }
  return (
    <fieldset disabled={disabled} className="crew">
      <legend>Model assignments</legend>
      <p>
        Each role revises the previous draft. Only picture receives enabled frames. Save credentials for each
        provider in Model setup before running.
      </p>
      {resolveCrew(base, assignments).map(({ label, config }, i) => (
        <div className="crew-role" key={label}>
          <strong>
            {i + 1} · {label}
          </strong>
          <span>
            {phase === label
              ? 'Running'
              : completed.includes(label)
                ? 'Reviewed draft ready'
                : config.model || 'Choose model'}
          </span>
          {i === 0 ? (
            <small>Uses the main model · {base.provider}</small>
          ) : (
            <>
              <select
                aria-label={label + ' provider'}
                value={assignments[i]?.provider ?? ''}
                onChange={(e) => {
                  const provider = e.target.value as Specialist | '';
                  change(
                    i,
                    provider
                      ? {
                          provider,
                          model:
                            getDirectorModel(provider) ||
                            (provider === 'openai'
                              ? 'gpt-6.3-astra'
                              : provider === 'gemini'
                                ? 'gemini-3.5-flash-lite'
                                : ''),
                        }
                      : null,
                  );
                }}
              >
                <option value="">Use main model</option>
                <option value="openai">OpenAI</option>
                <option value="gemini">Gemini</option>
                <option value="ollama">Local Ollama</option>
              </select>
              {assignments[i] && (
                <input
                  aria-label={label + ' model'}
                  value={assignments[i]!.model}
                  maxLength={180}
                  placeholder="Model ID"
                  onChange={(e) => change(i, { ...assignments[i]!, model: e.target.value })}
                />
              )}
            </>
          )}
        </div>
      ))}
    </fieldset>
  );
}
