import { memo, useMemo } from 'react';
import { usePoster } from './footage';
import type { Asset } from './project';
import type { Clip } from './timeline';

// Display source peaks for the used range, including retimed clips. Each
// column is a peak, never invented audio. A missing preview leaves the label.
export const ClipArt = memo(function ClipArt({
  asset,
  clip,
  fps,
  audio,
}: {
  asset: Asset;
  clip: Clip;
  fps: number;
  audio: boolean;
}) {
  const { image, peaks } = usePoster(asset);
  const path = useMemo(() => {
    if (!audio || !peaks?.length || !asset.duration) return '';
    const scale = peaks.length / (asset.duration * fps);
    const first = clip.sourceIn * scale;
    const length = clip.duration * (clip.effects?.finishing?.speed ?? 1) * scale;
    const bins = Math.min(400, Math.ceil(length));
    const lines: string[] = [];
    for (let i = 0; i < bins; i++) {
      const end = Math.min(peaks.length, Math.ceil(first + ((i + 1) * length) / bins));
      let peak = 0;
      for (let j = Math.floor(first + (i * length) / bins); j < end; j++) peak = Math.max(peak, peaks[j]);
      const amplitude = Math.max(0.35, Math.min(1, peak) * 15);
      lines.push('M' + ((i + 0.5) * 400) / bins + ' ' + (16 - amplitude) + 'v' + amplitude * 2);
    }
    return lines.join(' ');
  }, [audio, peaks, asset.duration, fps, clip]);
  if (!audio && image)
    return (
      <span aria-hidden="true" className="clip-poster" style={{ backgroundImage: 'url("' + image + '")' }} />
    );
  if (audio && path)
    return (
      <svg
        aria-label="Source waveform"
        role="img"
        className="clip-wave"
        viewBox="0 0 400 32"
        preserveAspectRatio="none"
      >
        <path d={path} stroke="currentColor" strokeWidth="1.1" />
      </svg>
    );
  return null;
});
