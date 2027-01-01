import { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { Project } from './project';
import { native } from './store';
import { audible } from './timeline';
import { addDelivery } from './deliveryQueue';

function stamp(frame: number, fps: number) {
  const ms = Math.round((frame * 1000) / fps);
  return (
    [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60]
      .map((v) => String(v).padStart(2, '0'))
      .join(':') +
    ',' +
    String(ms % 1000).padStart(3, '0')
  );
}
export function subtitleFile(project: Project) {
  const { fps } = project.settings;
  return project.tracks
    .filter((t) => t.kind === 'caption' && audible(t, project.tracks))
    .flatMap((t) => t.clips)
    .sort((a, b) => a.start - b.start)
    .flatMap((c) => {
      const text = c.caption?.words
        .filter((w) => w.start < c.sourceIn + c.duration && w.end > c.sourceIn)
        .map((w) => w.text)
        .join(' ')
        .replace(/\s+/gu, ' ')
        .trim();
      if (!text) return [];
      const plain = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      return [stamp(c.start, fps) + ' --> ' + stamp(c.start + c.duration, fps) + '\r\n' + plain + '\r\n'];
    })
    .map((v, i) => i + 1 + '\r\n' + v)
    .join('\r\n');
}

export function Exchange({ project, disabled }: { project: Project; disabled: boolean }) {
  const [path, setPath] = useState('');
  const [chosen, setChosen] = useState('');
  const [error, setError] = useState('');
  const [choosing, setChoosing] = useState(false);
  const tracks = project.tracks.filter(
    (t) => t.kind === 'audio' && t.clips.length && audible(t, project.tracks),
  );
  const track = tracks.find((t) => t.id === chosen);
  const blocked = track?.clips.some((c) => c.effects?.finishing?.autoDuck)
    ? 'Sidechain ducking depends on other tracks. Use gain automation before isolating this stem.'
    : track && track.clips.length > 128
      ? 'WAV stems support up to 128 clips on the chosen track.'
      : '';
  const captions = subtitleFile(project);
  async function browse() {
    setChoosing(true);
    try {
      const file = await invoke<string | null>('choose_export_path', { container: 'wav' });
      if (file) setPath(file);
    } catch (e) {
      setError(String(e));
    } finally {
      setChoosing(false);
    }
  }
  function queue() {
    if (!track || blocked) return;
    try {
      addDelivery(project, path, {
        stemTrackId: track.id,
        container: 'wav',
        encoder: 'pcm_f32le',
        height: 1080,
        fps: project.settings.fps,
        aspect: 'landscape',
        fill: 'fit',
        useProxy: false,
        trackGains: {},
        faceTracks: {},
      });
      setError('');
      setPath('');
    } catch (e) {
      setError(String(e));
    }
  }
  function download() {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([captions], { type: 'text/plain;charset=utf-8' }));
    a.download = 'StudioCut-r' + project.revision + '.srt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }
  if (!captions && (!native || !tracks.length)) return null;
  return (
    <details className="exchange">
      <summary>Audio stems and subtitles</summary>
      {captions && (
        <>
          <p>
            Enabled captions with clip timing. Animated word highlights and styling stay in the picture
            render.
          </p>
          <button className="button secondary" onClick={download}>
            Download subtitles (.srt)
          </button>
        </>
      )}
      {native && tracks.length > 0 && (
        <fieldset disabled={disabled || choosing}>
          <legend>WAV stem · 48 kHz stereo float</legend>
          <p>
            Full timeline length, original media, clip processing and track gain, before the master limiter.
            Queue one file per enabled track.
          </p>
          <label>
            Stem track
            <select aria-label="Stem track" value={track?.id ?? ''} onChange={(e) => setChosen(e.target.value)}>
              <option value="">Choose audio track</option>
              {tracks.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Stem output path
            <input
              placeholder="Full path to a new .wav file"
              value={path}
              onChange={(e) => setPath(e.target.value)}
            />
          </label>
          <div className="director-actions">
            <button className="button secondary" onClick={() => void browse()}>
              Browse WAV…
            </button>
            <button
              className="button secondary"
              disabled={!track || !!blocked || !path.trim()}
              onClick={queue}
            >
              Queue stem
            </button>
          </div>
          {(error || blocked) && <p role="alert">{blocked || error}</p>}
        </fieldset>
      )}
    </details>
  );
}
