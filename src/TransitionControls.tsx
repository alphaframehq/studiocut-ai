import { useState } from 'react';
import type { Clip } from './timeline';
import type { Finishing } from './finishing';
import { transformAt } from './previewComposition';

// Reuse the same source-frame opacity curve as manual keys and AI transforms.
// Do not overwrite opacity automation or move a linked clip to simulate a dissolve.
export function fadeKeys(clip: Clip, f: Finishing, length: number, edge: 'in' | 'out') {
  if (f.speed !== 1) throw new Error('Apply fades at original speed.');
  if (!Number.isSafeInteger(length) || length < 2 || length > clip.duration)
    throw new Error('Choose between 2 frames and the clip duration.');
  const first = clip.sourceIn,
    last = first + clip.duration - 1;
  const start = edge === 'in' ? first : last - length + 1;
  const end = start + length - 1;
  const keys = f.transforms;
  const frames = new Set([...keys.map((k) => k.frame), first, last, start, end]);
  if (frames.size > 64) throw new Error('This fade would exceed 64 transform keys.');
  // Include the interpolation segment up to the next key outside this fade:
  // adding a flat endpoint must never erase an existing ramp.
  for (const frame of frames)
    if (frame >= start && frame <= end && transformAt(keys, frame).opacity !== 1)
      throw new Error('This range already has opacity automation. Adjust the transform keys first.');
  return [...frames]
    .sort((a, b) => a - b)
    .map((frame) => {
      const value = transformAt(keys, frame);
      const fraction = (frame - start) / (length - 1);
      const opacity = frame < start || frame > end ? value.opacity : edge === 'in' ? fraction : 1 - fraction;
      return { ...value, frame, opacity };
    });
}
export function TransitionControls({
  clip,
  finishing,
  apply,
}: {
  clip: Clip;
  finishing: Finishing;
  apply: (patch: Partial<Finishing>) => Promise<void>;
}) {
  const [length, setLength] = useState(Math.min(12, clip.duration));
  const [error, setError] = useState('');
  function fade(edge: 'in' | 'out') {
    try {
      setError('');
      void apply({ transforms: fadeKeys(clip, finishing, length, edge) });
    } catch (err) {
      setError(String(err));
    }
  }
  return (
    <details>
      <summary>Fade and dissolve</summary>
      <p>
        Fade this picture to reveal the layer below, or black over an empty track. Overlap two video layers
        for a dissolve. Audio stays unchanged.
      </p>
      <label>
        Transition frames
        <input
          type="number"
          min={2}
          max={clip.duration}
          value={Number.isNaN(length) ? '' : length}
          onChange={(e) => setLength(e.currentTarget.valueAsNumber)}
        />
      </label>
      <div className="director-actions">
        <button className="button secondary" onClick={() => fade('in')}>
          Fade in
        </button>
        <button className="button secondary" onClick={() => fade('out')}>
          Fade out
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
